/**
 * Main WebRTC client implementation
 * Provides the public API for the WebRTC SDK
 */

import { ConfigManager } from './ConfigManager.js';
import { SipManager } from './SipManager.js';
import { SessionManager } from './SessionManager.js';
import { AudioManager } from './AudioManager.js';
import { CallStateStore } from './CallStateStore.js';
import { SDKEventEmitter, COGNIGY_WEBRTC_EVENTS } from './utils/events.js';
import { isWebRTCSupported, withTimeout } from './utils/helpers.js';
import type { ExtendedRTCSession } from './types/internal.js';
import { SDK_END_CAUSES } from './types/index.js';
import type {
	WebRTCClient as IWebRTCClient,
	WebRTCClientConfig,
	CallSession,
	CallEndInfo,
	CallStatus,
	ClientState,
	EndpointConfig,
	EventName,
	EventCallback,
	SendDTMFOptions
} from './types/index.js';

// JsSIP's own cause names, reused where the SDK ends a call for the same reason
const CONNECTION_ERROR = 'Connection Error';
const CANCELED = 'Canceled';
const INTERNAL_ERROR = 'Internal Error';
/** A call ticket is valid 120 s; past 100 s one is refetched, leaving room for clock skew and the INVITE's trip. */
const CALL_TICKET_MAX_AGE_MS = 100_000;

const isLive = (status: CallStatus) => status === 'connecting' || status === 'ringing' || status === 'answered';
const isTerminal = (status: CallStatus) => status === 'ended' || status === 'failed';

export class WebRTCClient extends SDKEventEmitter implements IWebRTCClient {
	private configManager: ConfigManager;
	private sipManager: SipManager;
	private sessionManager: SessionManager;
	private audioManager: AudioManager;
	private callStateStore = new CallStateStore();
	private isInitialized = false;
	private isDestroyed = false;
	private readonly callSetupTimeoutMs: number | undefined;
	private readonly disconnectAfterCall: boolean;
	private connectPromise: Promise<void> | null = null;
	private abortConnect: ((error: Error) => void) | null = null;
	private setupTimer: ReturnType<typeof setTimeout> | null = null;
	/** Session whose events drive the state; events from any other session are ignored. */
	private currentSessionId: string | null = null;
	/** Bumped by every new call attempt, so a late call ticket cannot dial for a newer attempt. */
	private callAttempt = 0;
	/**
	 * Call ticket connect() fetched for the first INVITE ('' when the endpoint issues none). Null once spent, so
	 * startCall() on a reused UA fetches a fresh one: a ticket is single use.
	 */
	private nextCallTicket: string | null = null;
	/** When nextCallTicket was fetched (ms epoch). */
	private nextCallTicketAt = 0;
	/** The userId the UA was created with: its From user, which a call ticket must be bound to. */
	private uaUserId: string | undefined;
	private startingCall: Promise<void> | null = null;

	constructor(config: WebRTCClientConfig) {
		super();
		this.callSetupTimeoutMs = config.callSetupTimeoutMs;
		this.disconnectAfterCall = config.disconnectAfterCall ?? false;

		// Validate WebRTC support
		if (!isWebRTCSupported()) {
			throw new Error('WebRTC is not supported in this environment');
		}
		// Initialize managers
		this.configManager = new ConfigManager(config.endpointUrl, config?.userId || undefined);
		this.sipManager = new SipManager();
		this.sipManager.setCallClient(config.callClient);
		this.sipManager.setRealtimeTranscription(config.realtimeTranscription === true);
		this.sessionManager = new SessionManager();
		this.audioManager = new AudioManager();

		// Set audio manager on session manager for direct audio handling
		this.sessionManager.setAudioManager(this.audioManager);

		if (config.captureAudio) {
			this.audioManager.setCaptureAudio(true);
		}

		// State first, so getState() is current inside public event listeners
		this.setupStateHandlers();
		this.setupEventHandlers();
	}

	/**
	 * Feed the state store from session events. Registered on the internal
	 * managers before the public forwarding.
	 */
	private setupStateHandlers(): void {
		const store = this.callStateStore;
		const sm = this.sessionManager;
		const isCurrent = (session: CallSession) => session.id === this.currentSessionId;

		let previousStatus = store.getState().status;
		store.on(COGNIGY_WEBRTC_EVENTS.STATE_CHANGED, (state: ClientState) => {
			const callFinished = isTerminal(state.status) && !isTerminal(previousStatus);
			previousStatus = state.status;
			// Before forwarding, so a connect() from a stateChanged listener isn't
			// aborted by this disconnect and subscribers see the UA already stopped
			if (callFinished && this.disconnectAfterCall) {
				this.disconnect().catch(() => undefined);
			}
			this.emit(COGNIGY_WEBRTC_EVENTS.STATE_CHANGED, state);
		});
		sm.on(COGNIGY_WEBRTC_EVENTS.SESSION_CREATED, (session) => {
			this.clearSetupTimer();
			this.currentSessionId = session.id;
			store.update({ session });
		});
		sm.on(COGNIGY_WEBRTC_EVENTS.RINGING, (session) => {
			if (isCurrent(session)) store.update({ status: 'ringing', session });
		});
		sm.on(COGNIGY_WEBRTC_EVENTS.ANSWERED, (session) => {
			if (isCurrent(session)) store.update({ status: 'answered', session });
		});
		// Detach on the terminal event: SessionManager keeps the session for a few
		// seconds, and its late events must not touch the final snapshot.
		const endCurrent = (status: 'ended' | 'failed', session: CallSession, endInfo: CallEndInfo) => {
			if (!isCurrent(session)) return;
			this.currentSessionId = null;
			store.update({ status, session, endInfo, remoteStream: null, localStream: null });
		};
		sm.on(COGNIGY_WEBRTC_EVENTS.ENDED, (session, endInfo) => endCurrent('ended', session, endInfo));
		sm.on(COGNIGY_WEBRTC_EVENTS.FAILED, (session, endInfo) => endCurrent('failed', session, endInfo));
		// Mute/hold changes only arrive here. Updates that change the session's
		// status are left to the lifecycle events, which also set `status`.
		sm.on(COGNIGY_WEBRTC_EVENTS.SESSION_UPDATED, (session) => {
			if (isCurrent(session) && session.status === store.getState().session?.status) {
				store.update({ session });
			}
		});
		sm.on(COGNIGY_WEBRTC_EVENTS.MUTED, (session) => {
			if (isCurrent(session)) store.update({ muted: true });
		});
		sm.on(COGNIGY_WEBRTC_EVENTS.UNMUTED, (session) => {
			if (isCurrent(session)) store.update({ muted: false });
		});
		// Keyed by session id: a replaced or ended session must not leak into the next call
		sm.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION, (info, sessionId: string) => {
			if (sessionId === this.currentSessionId) store.addTranscription(info);
		});
		sm.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION_UPDATE, (update, sessionId: string) => {
			if (sessionId === this.currentSessionId) store.upsertTranscription(update);
		});
		sm.on(COGNIGY_WEBRTC_EVENTS.STREAMS_CHANGED, (remoteStream, localStream, sessionId: string) => {
			if (sessionId === this.currentSessionId) store.update({ remoteStream, localStream });
		});

		// Transport lost mid-call. Before a session exists JsSIP is still
		// connecting or reconnecting, and the setup timer covers that.
		this.sipManager.on(COGNIGY_WEBRTC_EVENTS.DISCONNECTED, () => {
			if (!this.sessionManager.getRawSession()) {
				return;
			}
			this.endCallState('ended', null, CONNECTION_ERROR);
			this.disconnect().catch(() => undefined);
		});
	}

	private startSetupTimer(): void {
		this.clearSetupTimer();
		// Opt-in: connect-only consumers must not be failed by a timer
		if (!this.callSetupTimeoutMs) {
			return;
		}
		this.setupTimer = setTimeout(() => this.onSetupTimeout(), this.callSetupTimeoutMs);
	}

	private clearSetupTimer(): void {
		if (this.setupTimer) {
			clearTimeout(this.setupTimer);
			this.setupTimer = null;
		}
	}

	private onSetupTimeout(): void {
		this.setupTimer = null;
		// Detach first so the terminated session's own failed event doesn't win
		this.currentSessionId = null;
		if (this.sessionManager.getRawSession()) {
			try {
				this.sessionManager.terminate(480, 'Call setup timeout');
			} catch (error) {
				console.error('Failed to terminate session on setup timeout:', error);
			}
		}
		this.abortConnect?.(new Error('Call setup timeout'));
		this.teardown();
		this.endCallState('failed', 'local', SDK_END_CAUSES.SETUP_TIMEOUT);
	}

	/** Set a terminal state the SDK decided on, detached from any session. */
	private endCallState(status: 'ended' | 'failed', originator: CallEndInfo['originator'], cause: string, description: string | null = null): void {
		this.clearSetupTimer();
		this.currentSessionId = null;
		const existingSession = this.callStateStore.getState().session;
		const session = existingSession ? { ...existingSession, status } : null;
		this.callStateStore.update({
			status,
			session,
			endInfo: { originator, cause, description, reason: null },
			remoteStream: null,
			localStream: null,
		});
	}

	/** Stop audio, sessions and the UA; keeps every listener for the next call. */
	private teardown(): void {
		this.clearSetupTimer();
		this.audioManager.stopAudio();
		this.sessionManager.terminateAll();
		this.sipManager.stop();
		this.isInitialized = false;
		// The attempt being placed is over: the next connect() + startCall() must dial, not return it
		this.startingCall = null;
	}

	/** Reset the state for a new call and arm the setup timer. */
	private beginCall(): void {
		this.callAttempt++;
		this.currentSessionId = null;
		this.callStateStore.startCall();
		this.startSetupTimer();
	}

	/**
	 * Set up event handlers between managers
	 */
	private setupEventHandlers(): void {
		// SIP Manager events
		this.sipManager.on(COGNIGY_WEBRTC_EVENTS.CONNECTING, () => {
			this.emit(COGNIGY_WEBRTC_EVENTS.CONNECTING);
		});

		this.sipManager.on(COGNIGY_WEBRTC_EVENTS.CONNECTED, () => {
			this.emit(COGNIGY_WEBRTC_EVENTS.CONNECTED);
		});

		this.sipManager.on(COGNIGY_WEBRTC_EVENTS.DISCONNECTED, (info) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.DISCONNECTED, info);
		});

		this.sipManager.on('newRTCSession', (rtcSession) => {
			if (this.isDestroyed) return;
			this.sessionManager.createSession(rtcSession);
		});

		this.sipManager.on(COGNIGY_WEBRTC_EVENTS.ERROR, (error) => {
			this.emitError(error);
		});

		// Session Manager events
		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.SESSION_CREATED, (session) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.SESSION_CREATED, session);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.RINGING, (session) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.RINGING, session);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.ANSWERED, (session) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.ANSWERED, session);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.ENDED, (session, endInfo) => {
			this.audioManager.stopAudio();
			this.emit(COGNIGY_WEBRTC_EVENTS.ENDED, session, endInfo);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.FAILED, (session, endInfo) => {
			this.audioManager.stopAudio();
			this.emit(COGNIGY_WEBRTC_EVENTS.FAILED, session, endInfo);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.MUTED, (session) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.MUTED, session);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.UNMUTED, (session) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.UNMUTED, session);
		});



		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.INFO_SENT, (text, data) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.INFO_SENT, text, data);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.DTMF_SENT, (tones) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.DTMF_SENT, tones);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.INFO_RECEIVED, (info) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.INFO_RECEIVED, info);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION, (info) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION, info);
		});

		this.sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION_UPDATE, (update) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION_UPDATE, update);
		});

		// Audio Manager events
		this.audioManager.on(COGNIGY_WEBRTC_EVENTS.AUDIO_ENDED, () => {
			this.emit(COGNIGY_WEBRTC_EVENTS.AUDIO_ENDED);
		});

		this.audioManager.on(COGNIGY_WEBRTC_EVENTS.ERROR, (error) => {
			this.emitError(error);
		});
		this.audioManager.on(COGNIGY_WEBRTC_EVENTS.CAPTURE_AUDIO, (stream) => {
			this.emit(COGNIGY_WEBRTC_EVENTS.CAPTURE_AUDIO, stream);
		});

	}

	/**
	 * EventEmitter throws on an unhandled 'error', which would surface inside
	 * JsSIP's callbacks. Connection/setup failures also reach the state and
	 * connect()'s rejection; other errors (e.g. audio playback) only surface here.
	 */
	private emitError(error: Error): void {
		if (this.listenerCount(COGNIGY_WEBRTC_EVENTS.ERROR) > 0) {
			this.emit(COGNIGY_WEBRTC_EVENTS.ERROR, error);
		}
	}

	/**
	 * Fetch the endpoint configuration (cached; concurrent calls share one request).
	 * Does not validate SIP fields, so widgets can render configs connect() rejects.
	 */
	loadConfig(): Promise<EndpointConfig> {
		return this.configManager.fetchConfig();
	}

	getConfig(): EndpointConfig | null {
		return this.configManager.getConfig();
	}

	/**
	 * Set the SIP user id. The UA is created from it, so it is locked from the
	 * start of connect() until that attempt fails or is cancelled, or until
	 * disconnect() after it succeeded.
	 */
	setUserId(id: string): void {
		// Covers the config fetch, before any UA exists
		if (this.abortConnect) {
			throw new Error('Cannot change userId while connecting');
		}
		if (this.sipManager.getUserAgent()) {
			throw new Error('Cannot change userId while connected');
		}
		this.configManager.setUserId(id);
	}

	/**
	 * Connect to the SIP server and start a new call attempt: resets the state
	 * to `connecting` and arms the setup timer (if `callSetupTimeoutMs` is set).
	 * While a call is in progress it returns the in-flight promise.
	 *
	 * Rejects (`Failed to connect: …`) on config or connection
	 * failure (state `failed`), when the setup timeout fires (`SETUP_TIMEOUT`),
	 * and when the attempt is cancelled by endCall() or disconnect() (state
	 * `ended`, cause `Canceled`).
	 */
	connect(): Promise<void> {
		if (this.isDestroyed) {
			return Promise.reject(new Error('Client has been destroyed'));
		}
		if (this.connectPromise && isLive(this.callStateStore.getState().status)) {
			return this.connectPromise;
		}

		this.beginCall();
		const promise = this.establishConnection();
		this.connectPromise = promise;
		return promise;
	}

	private async establishConnection(): Promise<void> {
		let cause: string = CONNECTION_ERROR;
		let aborted = false;
		let abortError: Error | null = null;
		let removeListeners = () => {};
		let abort!: (error: Error) => void;
		const abortion = new Promise<never>((_, reject) => {
			abort = (error: Error) => {
				aborted = true;
				abortError = error;
				reject(error);
			};
		});
		abortion.catch(() => undefined);
		this.abortConnect = abort;
		const abortable = <T>(promise: Promise<T>) => Promise.race([promise, abortion]);

		try {
			if (this.isConnected()) {
				return;
			}

			cause = SDK_END_CAUSES.CONFIG_FETCH_FAILED;
			await abortable(this.loadConfig());
			// A cached config wins the race against a same-tick abort
			if (aborted) {
				throw abortError ?? new Error(CANCELED);
			}
			cause = SDK_END_CAUSES.CONFIG_INVALID;
			this.configManager.assertCallable();
			cause = SDK_END_CAUSES.WIDGET_INACTIVE;
			if (!this.configManager.isActive()) {
				throw new Error('WebRTC widget is not active in the configuration');
			}
			// Before the UA exists, because the ticket's userId becomes the From user
			cause = SDK_END_CAUSES.CONFIG_FETCH_FAILED;
			const callTicket = await abortable(this.configManager.fetchCallTicket());
			if (aborted) {
				throw abortError ?? new Error(CANCELED);
			}
			cause = CONNECTION_ERROR;

			const sipCredentials = this.configManager.getSipCredentials();
			this.uaUserId = sipCredentials.userId;
			this.sipManager.initialize(
				{
					fullUsername: sipCredentials.fullUsername,
					password: sipCredentials.password,
					username: sipCredentials.username,
					userId: sipCredentials.userId,
					organisationId: sipCredentials.organisationId,
					projectId: sipCredentials.projectId,
					endpointId: sipCredentials.endpointId,
				},
				{
					wsUri: sipCredentials.wsUri,
					pcConfig: this.configManager.getPeerConnectionConfig(),
				}
			);

			await abortable(
				withTimeout(
					new Promise<void>((resolve, reject) => {
						const sip = this.sipManager;
						const onConnected = () => resolve();
						const onError = (error: Error) => reject(error);

						sip.on(COGNIGY_WEBRTC_EVENTS.CONNECTED, onConnected);
						sip.on(COGNIGY_WEBRTC_EVENTS.ERROR, onError);
						removeListeners = () => {
							sip.off(COGNIGY_WEBRTC_EVENTS.CONNECTED, onConnected);
							sip.off(COGNIGY_WEBRTC_EVENTS.ERROR, onError);
						};

						sip.start();
					}),
					15000
				)
			);
			// An abort can land after the wait settled but before this continuation
			if (aborted) {
				throw abortError ?? new Error(CANCELED);
			}
			this.isInitialized = true;
			this.nextCallTicket = callTicket;
			this.nextCallTicketAt = Date.now();
		} catch (error) {
			// Whoever aborted has already torn down and set the state
			if (!aborted) {
				this.teardown();
				this.endCallState('failed', null, cause);
			}
			throw new Error(`Failed to connect: ${error instanceof Error ? error.message : 'Unknown error'}`);
		} finally {
			removeListeners();
			if (this.abortConnect === abort) {
				this.abortConnect = null;
			}
		}
	}

	/**
	 * Disconnect from the SIP server. Cancels a pending connect(); a call that
	 * has no session yet ends with cause `Canceled`.
	 */
	async disconnect(): Promise<void> {
		if (!this.isInitialized && !this.sipManager.getUserAgent() && !this.abortConnect) {
			return;
		}

		try {
			this.cancelOrTeardown(new Error('Disconnected'));
		} catch (error) {
			console.error('Error during disconnect:', error);
			throw new Error(`Failed to disconnect: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/** Tear down; a live call without a session ends as `Canceled`. */
	private cancelOrTeardown(reason: Error): void {
		const canceling = isLive(this.callStateStore.getState().status) && !this.sessionManager.getRawSession();
		this.abortConnect?.(reason);
		this.teardown();
		if (canceling) {
			this.endCallState('ended', 'local', CANCELED);
		}
	}

	/** Enable or disable Voice Gateway realtime transcripts for the next call. */
	setRealtimeTranscription(enabled: boolean): void {
		this.sipManager.setRealtimeTranscription(enabled);
	}

	/**
	 * Start a call. No-op while a session is live; while a call is being placed it returns that promise. On a
	 * connected client after an earlier call (no new connect()), resets the state and arms the setup timer like
	 * connect() does, and fetches a fresh call ticket first (runtime endpoints). Does not re-check the
	 * connection: JsSIP dials and reconnects the transport itself.
	 */
	async startCall(): Promise<void> {
		if (!this.isInitialized) {
			throw new Error('Client not connected. Call connect() first.');
		}

		if (this.sessionManager.getRawSession()) {
			return;
		}
		if (this.startingCall) {
			return this.startingCall;
		}

		if (this.callStateStore.getState().status !== 'connecting') {
			this.beginCall();
		}

		const promise = this.dial().finally(() => {
			if (this.startingCall === promise) {
				this.startingCall = null;
			}
		});
		this.startingCall = promise;
		return promise;
	}

	private async dial(): Promise<void> {
		// A ticket connect() fetched too long ago may expire before the SBC checks it: fetch a fresh one instead
		let callTicket = Date.now() - this.nextCallTicketAt < CALL_TICKET_MAX_AGE_MS ? this.nextCallTicket : null;
		this.nextCallTicket = null;

		if (callTicket === null && this.configManager.isRuntimeEndpoint()) {
			const attempt = this.callAttempt;
			// endCall(), disconnect() or the setup timeout may end this attempt while the ticket is in flight
			const ended = () => attempt !== this.callAttempt || !this.isInitialized || this.callStateStore.getState().status !== 'connecting';
			try {
				callTicket = await this.configManager.fetchCallTicket();
			} catch (error) {
				const message = error instanceof Error ? error.message : 'Unknown error';
				if (!ended()) {
					this.endCallState('failed', 'local', SDK_END_CAUSES.CONFIG_FETCH_FAILED, message);
				}
				throw new Error(`Failed to start call: ${message}`);
			}
			if (ended()) {
				throw new Error(`Failed to start call: ${this.callStateStore.getState().endInfo?.cause ?? CANCELED}`);
			}
			// The From user is fixed when the UA is created; Voice Gateway refuses a ticket bound to anyone else
			const ticketUserId = this.configManager.getSipCredentials().userId;
			if (ticketUserId !== this.uaUserId) {
				const message = `Call ticket is bound to userId ${ticketUserId}, but this connection calls as ${this.uaUserId}. Reconnect to call as ${ticketUserId}.`;
				this.endCallState('failed', 'local', SDK_END_CAUSES.CONFIG_FETCH_FAILED, message);
				throw new Error(`Failed to start call: ${message}`);
			}
		}

		try {
			this.sipManager.call(this.configManager.getCallTarget(), { callTicket: callTicket ?? undefined });
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error';
			this.endCallState('failed', 'local', INTERNAL_ERROR, message);
			throw new Error(`Failed to start call: ${message}`);
		}
	}

	/**
	 * End the current call. Before a session exists (still connecting), stops
	 * the UA and ends with cause `Canceled`; otherwise sends 480 and the state
	 * follows the session's events.
	 */
	async endCall(): Promise<void> {
		if (!this.sessionManager.getRawSession() && isLive(this.callStateStore.getState().status)) {
			this.cancelOrTeardown(new Error(CANCELED));
			return;
		}
		this.clearSetupTimer();
		try {
			this.sessionManager.terminate(480, 'Ended by user');
		} catch (error) {
			throw new Error(`Failed to end call: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * Mute the current call
	 */
	async mute(): Promise<void> {
		try {
			this.sessionManager.mute();
		} catch (error) {
			throw new Error(`Failed to mute call: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * Unmute the current call
	 */
	async unmute(): Promise<void> {
		try {
			this.sessionManager.unmute();
		} catch (error) {
			throw new Error(`Failed to unmute call: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * connect() then startCall(). Rejects like connect(), including when the
	 * attempt is cancelled via endCall() or the setup timeout fires. A cancel
	 * or timeout after connect() resolved but before dialing rejects with
	 * `Failed to connect: <end cause>` (e.g. `Canceled`, `SETUP_TIMEOUT`).
	 */
	async connectAndCall(): Promise<void> {
		await this.connect();
		const { status, endInfo } = this.callStateStore.getState();
		if (isTerminal(status)) {
			throw new Error(`Failed to connect: ${endInfo?.cause ?? CANCELED}`);
		}
		await this.startCall();
	}

	/**
	 * Send DTMF tones
	 */
	async sendDTMF(tones: string | number, options?: SendDTMFOptions): Promise<void> {
		try {
			this.sessionManager.sendDTMF(tones, options);
		} catch (error) {
			throw new Error(`Failed to send DTMF: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * Send info message
	 */
	async sendInfo(text: string, data: Record<string, any> = {}): Promise<void> {
		try {
			this.sessionManager.sendInfo(text, data);
		} catch (error) {
			throw new Error(`Failed to send info: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * Add event listener
	 */
	on<T extends EventName>(event: T, callback: EventCallback<T>): this {
		super.on(event, callback as any);
		return this;
	}

	/**
	 * Remove event listener
	 */
	off<T extends EventName>(event: T, callback: EventCallback<T>): this {
		super.off(event, callback as any);
		return this;
	}

	/**
	 * Check if connected to SIP server
	 */
	isConnected(): boolean {
		return this.isInitialized && this.sipManager.isConnected();
	}

	/**
	 * Get current active session
	 */
	getCurrentSession(): CallSession | null {
		return this.sessionManager.getActiveSession();
	}

	/** Audio from the remote party, e.g. for a visualizer. Null outside a call. */
	getRemoteStream(): MediaStream | null {
		return this.callStateStore.getState().remoteStream;
	}

	getState(): ClientState {
		return this.callStateStore.getState();
	}

	subscribe(listener: (state: ClientState) => void): () => void {
		this.on(COGNIGY_WEBRTC_EVENTS.STATE_CHANGED, listener);
		return () => {
			this.off(COGNIGY_WEBRTC_EVENTS.STATE_CHANGED, listener);
		};
	}

	/**
	 * Advanced/unstable: underlying JsSIP session.
	 */
	getRawSession(): ExtendedRTCSession | null {
		return this.sessionManager.getRawSession();
	}

	/**
	 * Destroy the client and clean up resources
	 */
	async destroy(): Promise<void> {
		if (this.isDestroyed) {
			return;
		}

		try {
			await this.disconnect();
			this.clearSetupTimer();

			// Clean up managers
			this.audioManager.destroy();
			this.sessionManager.destroy();
			this.sipManager.destroy();

			// Clear configuration
			this.configManager.clearConfig();

			// Remove all event listeners
			this.removeAllListeners();

			this.isDestroyed = true;

		} catch (error) {
			console.error('Error during destroy:', error);
			throw new Error(`Failed to destroy client: ${error instanceof Error ? error.message : 'Unknown error'}`);
		}
	}

	/**
	 * Get client status information
	 */
	getStatus(): {
		connected: boolean;
		activeSession: CallSession | null;
		audioState: any;
	} {
		return {
			connected: this.sipManager.isConnected(),
			activeSession: this.getCurrentSession(),
			audioState: this.audioManager.getState(),
		};
	}
}
