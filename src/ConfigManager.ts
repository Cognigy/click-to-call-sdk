/**
 * Configuration management for the WebRTC SDK
 */

import type { EndpointConfig } from './types/index.js';
import { randomId, validateEndpointConfig, withTimeout } from './utils/helpers.js';

export class ConfigManager {
	private config: EndpointConfig | null = null;
	private readonly endpointUrl: string;
	private userId: string;
	private userProvidedId: boolean;
	/** The `sub` of the last call ticket: the From user while set, because Voice Gateway refuses any other. */
	private ticketUserId: string | null = null;
	private inFlight: Promise<EndpointConfig> | null = null;
	/** Bumped by clearConfig(); a response from an older generation is not cached. */
	private generation = 0;

	constructor(endpointUrl: string, userId?: string) {
		this.endpointUrl = endpointUrl;
		this.userId = userId || '';
		this.userProvidedId = !!userId;
	}

	/**
	 * Fetch configuration from the endpoint. Cached on success; concurrent calls
	 * share one request. Does not validate SIP fields, see assertCallable().
	 */
	fetchConfig(): Promise<EndpointConfig> {
		if (this.config) {
			return Promise.resolve(this.config);
		}
		if (this.inFlight) {
			return this.inFlight;
		}

		const request = this.requestConfig(this.generation).finally(() => {
			// clearConfig() may have replaced this request already
			if (this.inFlight === request) {
				this.inFlight = null;
			}
		});
		this.inFlight = request;
		return request;
	}

	private async requestConfig(generation: number): Promise<EndpointConfig> {
		try {
			const config = await this.getJson(this.endpointUrl);

			// Cleared while in flight: hand the result back, don't cache it
			if (generation !== this.generation) {
				return config;
			}
			this.config = config;

			if (!this.userProvidedId) {
				const originalEndpointName = config?.endpointSettings?.endpointName || '';
				const endpointName = originalEndpointName.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase() || 'endpoint';
				this.userId = `webrtc-sdk-${endpointName}-${randomId()}`;
			}

			return config;
		} catch (error) {
			throw new Error(`Configuration fetch failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * Fetch a single-use call ticket for the next INVITE of a runtime endpoint: the same handshake, with
	 * `?userId=`. Never cached, because a ticket is spent by one INVITE and expires after 120 s. Leaves the
	 * cached config alone, so a widget keeps rendering it. The handshake binds the ticket to a userId (its
	 * `sub`, usually the one sent), which becomes the From user.
	 *
	 * Resolves '' for a legacy endpoint and when the endpoint issues no ticket (the feature is off).
	 * Needs a loaded config.
	 */
	async fetchCallTicket(): Promise<string> {
		if (!this.isRuntimeEndpoint()) {
			return '';
		}
		const userId = this.ticketUserId ?? this.userId;
		const generation = this.generation;
		try {
			// URL-aware, so a #fragment cannot swallow userId and an existing userId is replaced, not duplicated
			const url = new URL(this.endpointUrl, globalThis.location?.href);
			url.searchParams.set('userId', userId);
			const config = await this.getJson(url.href);
			const { callTicket, userId: sub } = config?.endpointSettings?.sipConnectivityInfo ?? {};
			// setUserId() or clearConfig() while in flight: the answer belongs to another identity
			if (sub && generation === this.generation && (this.ticketUserId ?? this.userId) === userId) {
				this.ticketUserId = sub;
			}
			return typeof callTicket === 'string' ? callTicket : '';
		} catch (error) {
			throw new Error(`Call ticket fetch failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/** GET as a simple CORS request (no custom headers, so no preflight). */
	private async getJson(url: string): Promise<any> {
		const response = await withTimeout(
			fetch(url, {
				method: 'GET',
			}),
			10000 // 10 second timeout
		);

		if (!response.ok) {
			throw new Error(`Failed to fetch config: ${response.status} ${response.statusText}`);
		}

		return response.json();
	}

	/**
	 * Override the SIP user id. Wins over the constructor value and over the
	 * id generated during fetch.
	 */
	setUserId(id: string): void {
		if (!id) {
			throw new Error('userId must be a non-empty string');
		}
		this.userId = id;
		this.userProvidedId = true;
		this.ticketUserId = null;
	}

	/**
	 * Throw unless the loaded config has what a SIP connection needs.
	 */
	assertCallable(): void {
		if (!this.config || !validateEndpointConfig(this.config)) {
			throw new Error('Invalid endpoint configuration received');
		}
	}

	/**
	 * Get the current configuration
	 */
	getConfig(): EndpointConfig | null {
		return this.config;
	}

	/**
	 * Extract SIP credentials from the configuration
	 */
	getSipCredentials() {
		if (!this.config) {
			throw new Error('Configuration not loaded');
		}

		const sipInfo = this.config.endpointSettings.sipConnectivityInfo;
		const runtime = this.isRuntimeEndpoint();
		const userId = this.ticketUserId ?? this.userId;

		return {
			fullUsername: `${userId ?? ''}@${sipInfo.realm}`,
			userId,
			password: sipInfo.password,
			username: sipInfo.username,
			wsUri: sipInfo.wsUri,
			applicationSid: sipInfo.applicationSid,
			realm: sipInfo.realm,
			organisationId: this.config.organisationId,
			projectId: this.config.projectId,
			endpointId: runtime ? this.config.endpointSettings.endpointId : undefined,
		};
	}

	/** The handshake sends endpointId for legacy endpoints too, so the missing SIP credentials decide. */
	isRuntimeEndpoint(): boolean {
		if (!this.config) {
			throw new Error('Configuration not loaded');
		}

		const { organisationId, projectId, endpointSettings } = this.config;
		const { realm, applicationSid } = endpointSettings.sipConnectivityInfo;

		return !!(organisationId && projectId && endpointSettings.endpointId) && !realm && !applicationSid;
	}

	/**
	 * Get the application SID for making calls
	 */
	getApplicationSid(): string {
		if (!this.config) {
			throw new Error('Configuration not loaded');
		}

		return this.config.endpointSettings.sipConnectivityInfo.applicationSid;
	}

	/** Bare endpointId for runtime endpoints; app-<applicationSid> for legacy ones. */
	getCallTarget(): string {
		if (!this.config) {
			throw new Error('Configuration not loaded');
		}

		const { endpointSettings } = this.config;
		const { endpointId } = endpointSettings;

		// isRuntimeEndpoint() implies endpointId; the check only narrows the type.
		return this.isRuntimeEndpoint() && endpointId
			? endpointId
			: `app-${endpointSettings.sipConnectivityInfo.applicationSid}`;
	}

	/**
	 * Check if the widget is active
	 */
	isActive(): boolean {
		return this.config?.endpointSettings?.webrtcWidgetConfig?.active ?? false;
	}


	/**
	 * Get privacy notice settings
	 */
	getPrivacySettings() {
		return this.config?.settings?.privacyNotice ?? {
			enabled: false,
			text: '',
			cancelButtonText: 'Cancel',
			submitButtonText: 'Accept',
			urlText: '',
			url: '',
		};
	}

	/**
	 * Clear the cached configuration
	 */
	clearConfig(): void {
		this.config = null;
		this.inFlight = null;
		this.ticketUserId = null;
		this.generation++;
	}

	/**
	 * Validate the current configuration
	 */
	isConfigValid(): boolean {
		return this.config ? validateEndpointConfig(this.config) : false;
	}

	/**
	 * Get WebRTC peer connection configuration
	 */
	getPeerConnectionConfig(): RTCConfiguration | undefined {
		// Default STUN servers - can be overridden by client config
		return undefined;
	}
}

/**
 * Create a configuration manager instance
 */
export function createConfigManager(endpointUrl: string): ConfigManager {
	return new ConfigManager(endpointUrl);
}
