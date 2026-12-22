/**
 * Call lifecycle: setup timeout, disconnectAfterCall, connect failures, re-calls.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebRTCClient } from '../../WebRTCClient.js';
import { SDK_END_CAUSES } from '../../index.js';
import type { WebRTCClientConfig } from '../../types/index.js';
import { mockEndpointConfig, mockWebRTCClientConfig, mockFetchResponses } from '../mocks/fixtures.js';
import type { MockUA as MockUAType } from '../mocks/jssip.js';

const ua = vi.hoisted(() => ({
	instances: [] as any[],
	hangConnect: false,
	silentCall: false,
}));

vi.mock('jssip', async () => {
	const { MockUA, MockWebSocketInterface } = await import('../mocks/jssip.js');
	const { vi: v } = await import('vitest');
	class RecordingUA extends MockUA {
		constructor(config: any) {
			super(config);
			ua.instances.push(this);
			if (ua.hangConnect) {
				this.start = v.fn(() => {
					setTimeout(() => this.emit('connecting'), 5);
				});
			}
			if (ua.silentCall) {
				this.call = v.fn();
			}
		}
	}
	return { UA: RecordingUA, WebSocketInterface: MockWebSocketInterface };
});

const lastUA = (): MockUAType => ua.instances[ua.instances.length - 1];

const respondWith = (body: unknown) => {
	global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(body) });
};

describe('WebRTCClient call lifecycle', () => {
	let client: WebRTCClient;

	const create = (config: Partial<WebRTCClientConfig> = {}) => {
		// The widget passes 10000; the SDK itself has no default timer
		client = new WebRTCClient({ ...mockWebRTCClientConfig, callSetupTimeoutMs: 10_000, ...config });
		return client;
	};

	const connect = async () => {
		const p = client.connect();
		await vi.advanceTimersByTimeAsync(20);
		await p;
	};

	/** connect, dial and let the mock UA create the session and ring */
	const ring = async () => {
		await connect();
		await client.startCall();
		await vi.advanceTimersByTimeAsync(20);
		return lastUA().getLastSession();
	};

	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.clearAllMocks();
		ua.instances.length = 0;
		ua.hangConnect = false;
		ua.silentCall = false;
		global.fetch = vi.fn().mockResolvedValue(mockFetchResponses.success);
	});

	afterEach(async () => {
		await client?.destroy();
		vi.useRealTimers();
	});

	it('exports the SDK end causes', () => {
		expect(SDK_END_CAUSES).toEqual({
			CONFIG_FETCH_FAILED: 'CONFIG_FETCH_FAILED',
			CONFIG_INVALID: 'CONFIG_INVALID',
			WIDGET_INACTIVE: 'WIDGET_INACTIVE',
			SETUP_TIMEOUT: 'SETUP_TIMEOUT',
		});
	});

	describe('setup timeout', () => {
		it('setup timeout fails the call with SETUP_TIMEOUT and stops the UA', async () => {
			ua.silentCall = true;
			create();
			await connect();
			await client.startCall();

			await vi.advanceTimersByTimeAsync(10_001);

			expect(client.getState().status).toBe('failed');
			expect(client.getState().endInfo).toEqual({ originator: 'local', cause: 'SETUP_TIMEOUT', description: null, reason: null });
			expect(lastUA().stop).toHaveBeenCalled();
			expect(client.isConnected()).toBe(false);
		});

		it('rejects a pending connect when the setup timeout fires first', async () => {
			global.fetch = vi.fn(() => new Promise(() => {})) as any;
			create();
			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/^Failed to connect: Call setup timeout/);

			await vi.advanceTimersByTimeAsync(10_001);

			await settled;
			expect(client.getState().endInfo?.cause).toBe(SDK_END_CAUSES.SETUP_TIMEOUT);
		});

		it('terminates the current session with 480 when the timeout fires', async () => {
			create();
			const p = client.connect();
			await vi.advanceTimersByTimeAsync(20);
			await p;
			// Session exists but the timer is still running: re-arm it by hand
			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);
			const session = lastUA().getLastSession();
			(client as any).startSetupTimer();

			await vi.advanceTimersByTimeAsync(10_001);

			expect(session.terminate).toHaveBeenCalledWith({ status_code: 480, reason_phrase: 'Call setup timeout' });
			expect(client.getState().endInfo?.cause).toBe(SDK_END_CAUSES.SETUP_TIMEOUT);
		});

		it('setup timeout is cleared once the session is created', async () => {
			create();
			await ring();

			await vi.advanceTimersByTimeAsync(20_000);

			expect(client.getState().status).toBe('ringing');
		});

		it('arms no timer without callSetupTimeoutMs', async () => {
			client = new WebRTCClient(mockWebRTCClientConfig);
			await connect();

			await vi.advanceTimersByTimeAsync(20_000);

			expect(client.isConnected()).toBe(true);
			expect(client.getState().status).toBe('connecting');
			expect(lastUA().stop).not.toHaveBeenCalled();
		});

		it('honours a custom callSetupTimeoutMs', async () => {
			ua.silentCall = true;
			create({ callSetupTimeoutMs: 3000 });
			await connect();
			await client.startCall();

			await vi.advanceTimersByTimeAsync(2900);
			expect(client.getState().status).toBe('connecting');
			await vi.advanceTimersByTimeAsync(200);
			expect(client.getState().status).toBe('failed');
			expect(client.getState().endInfo?.cause).toBe('SETUP_TIMEOUT');
		});
	});

	describe('endCall', () => {
		it('endCall before session stops the UA and ends', async () => {
			ua.silentCall = true;
			create();
			await connect();
			await client.startCall();

			await expect(client.endCall()).resolves.toBeUndefined();

			expect(lastUA().stop).toHaveBeenCalled();
			expect(client.getState().status).toBe('ended');
			expect(client.getState().endInfo).toEqual({ originator: 'local', cause: 'Canceled', description: null, reason: null });
			// timer is cleared: nothing overwrites the Canceled state
			await vi.advanceTimersByTimeAsync(20_000);
			expect(client.getState().endInfo?.cause).toBe('Canceled');
		});

		it('endCall while connect is pending cancels it without throwing', async () => {
			create();
			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/^Failed to connect: Canceled/);

			await expect(client.endCall()).resolves.toBeUndefined();

			await settled;
			expect(client.getState().status).toBe('ended');
			expect(client.getState().endInfo?.cause).toBe('Canceled');
			await vi.advanceTimersByTimeAsync(100);
			expect(ua.instances.length).toBeLessThanOrEqual(1);
			expect(client.isConnected()).toBe(false);
		});

		it('connectAndCall rejects with the cancel when endCall lands after connect resolved', async () => {
			create();
			// Queued ahead of connectAndCall's own await on the same in-flight promise
			void client.connect().then(() => client.endCall());
			const p = client.connectAndCall();
			const settled = expect(p).rejects.toThrow(/^Failed to connect: Canceled$/);

			await vi.advanceTimersByTimeAsync(20);

			await settled;
			expect(lastUA().call).not.toHaveBeenCalled();
			expect(client.getState().status).toBe('ended');
			expect(client.getState().endInfo?.cause).toBe('Canceled');
		});

		it('endCall with a session terminates it with 480 Ended by user', async () => {
			create();
			const session = await ring();

			await client.endCall();

			expect(session.terminate).toHaveBeenCalledWith({ status_code: 480, reason_phrase: 'Ended by user' });
			expect(client.getState().status).toBe('ringing');
			session.simulateEnded('Canceled');
			expect(client.getState().status).toBe('ended');
		});
	});

	describe('transport loss', () => {
		it('disconnect while ringing ends the call with Connection Error', async () => {
			create();
			await ring();

			lastUA().emit('disconnected', { code: 1006 });

			expect(client.getState().status).toBe('ended');
			expect(client.getState().session?.status).toBe('ended');
			expect(client.getState().endInfo).toEqual({ originator: null, cause: 'Connection Error', description: null, reason: null });
			expect(lastUA().stop).toHaveBeenCalled();
			expect(client.isConnected()).toBe(false);
		});

		it('disconnect while answered clears active streams and marks session ended', async () => {
			create();
			const session = await ring();
			session.simulatePeerConnection();
			session._connection.getReceivers.mockReturnValue([{ track: { kind: 'audio' } }]);
			session._connection.getSenders.mockReturnValue([{ track: { kind: 'audio' } }]);
			session._connection.dispatch('track', {});
			session.simulateAccepted();

			expect(client.getState().status).toBe('answered');
			expect(client.getState().remoteStream).not.toBeNull();
			expect(client.getState().localStream).not.toBeNull();

			lastUA().emit('disconnected', { code: 1006 });

			expect(client.getState().status).toBe('ended');
			expect(client.getState().session?.status).toBe('ended');
			expect(client.getState().remoteStream).toBeNull();
			expect(client.getState().localStream).toBeNull();
			expect(client.getRemoteStream()).toBeNull();
			expect(client.getState().endInfo).toEqual({ originator: null, cause: 'Connection Error', description: null, reason: null });
		});

		it('disconnect before a session is ignored', async () => {
			ua.silentCall = true;
			create();
			await connect();

			lastUA().emit('disconnected', { code: 1006 });

			expect(client.getState().status).toBe('connecting');
			expect(lastUA().stop).not.toHaveBeenCalled();
		});

		it('startCall after a transport drop before the session still dials', async () => {
			create();
			await connect();
			const dial = lastUA().call;

			lastUA().emit('disconnected', { code: 1006 });
			await expect(client.startCall()).resolves.toBeUndefined();
			await vi.advanceTimersByTimeAsync(20);

			expect(dial).toHaveBeenCalledTimes(1);
			expect(dial).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({ extraHeaders: expect.arrayContaining(['X-VG-CALL-CLIENT: click-to-call-sdk']) })
			);
			expect(client.getState().status).toBe('ringing');
		});

		it('still emits disconnected after disconnect() without changing state', async () => {
			create();
			await connect();
			const disconnected = vi.fn();
			client.on('disconnected', disconnected);
			await client.disconnect();
			const states = vi.fn();
			client.subscribe(states);

			// MockUA.stop emits disconnected 50 ms later
			await vi.advanceTimersByTimeAsync(60);

			expect(disconnected).toHaveBeenCalledTimes(1);
			expect(states).not.toHaveBeenCalled();
			expect(client.isConnected()).toBe(false);
		});

		it('a late newRTCSession from a stopped UA creates no session and the next call dials', async () => {
			create();
			await connect();
			await client.startCall();
			// MockUA.call announces the session 10 ms later
			const oldUA = lastUA();
			await client.disconnect();
			const created = vi.fn();
			const states = vi.fn();
			client.on('sessionCreated', created);
			client.subscribe(states);

			await vi.advanceTimersByTimeAsync(20);

			expect(oldUA.getSessions()).toHaveLength(1);
			expect(created).not.toHaveBeenCalled();
			expect(states).not.toHaveBeenCalled();
			expect(client.getRawSession()).toBeNull();

			await connect();
			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);
			expect(lastUA()).not.toBe(oldUA);
			expect(lastUA().call).toHaveBeenCalledTimes(1);
			expect(client.getState().status).toBe('ringing');
		});

		it('ignores disconnected from a UA that was already stopped', async () => {
			create({ disconnectAfterCall: true });
			const first = await ring();
			first.simulateEnded();
			const oldUA = lastUA();

			await ring();
			// MockUA.stop emits disconnected 50 ms later; the old UA must not end call 2
			oldUA.emit('disconnected', {});

			expect(client.getState().status).toBe('ringing');
		});
	});

	describe('public lifecycle events see the current state', () => {
		it.each([false, true])('ringing/answered/ended see their own status (disconnectAfterCall: %s)', async (disconnectAfterCall) => {
			create({ disconnectAfterCall });
			const seen: [string, string][] = [];
			for (const event of ['ringing', 'answered', 'ended'] as const) {
				client.on(event, () => seen.push([event, client.getState().status]));
			}
			const ended = vi.fn();
			client.on('ended', ended);

			const session = await ring();
			session.simulateAccepted();
			session.simulateEnded();

			expect(seen).toEqual([
				['ringing', 'ringing'],
				['answered', 'answered'],
				['ended', 'ended'],
			]);
			expect(ended).toHaveBeenCalledTimes(1);
			expect(ended.mock.calls[0][1]).toEqual(client.getState().endInfo);
			expect(ended.mock.calls[0][1]).toMatchObject({ originator: 'local', cause: 'BYE' });
			expect(lastUA().stop).toHaveBeenCalledTimes(disconnectAfterCall ? 1 : 0);
		});

		it.each([false, true])('failed sees its own status (disconnectAfterCall: %s)', async (disconnectAfterCall) => {
			create({ disconnectAfterCall });
			const failed = vi.fn(() => client.getState().status);
			client.on('failed', failed);

			const session = await ring();
			session.simulateFailed();

			expect(failed).toHaveBeenCalledTimes(1);
			expect(failed.mock.results[0].value).toBe('failed');
			expect(failed.mock.calls[0][1]).toEqual(client.getState().endInfo);
			expect(failed.mock.calls[0][1]).toMatchObject({ originator: 'remote', cause: 'Request Timeout' });
			expect(lastUA().stop).toHaveBeenCalledTimes(disconnectAfterCall ? 1 : 0);
		});
		it('connect() from a public ended listener is not aborted by the auto-disconnect', async () => {
			create({ disconnectAfterCall: true });
			const first = await ring();
			let next: Promise<void> | null = null;
			client.on('ended', () => {
				next = client.connect();
			});

			first.simulateEnded();
			expect(next).not.toBeNull();
			await vi.advanceTimersByTimeAsync(20);
			await next;

			expect(ua.instances).toHaveLength(2);
			expect(client.isConnected()).toBe(true);
			expect(client.getState().status).toBe('connecting');
		});
	});

	describe('disconnectAfterCall and re-calls', () => {
		it('second call after disconnectAfterCall emits events again', async () => {
			create({ disconnectAfterCall: true });
			const events: string[] = [];
			client.on('ringing', () => events.push('ringing'));
			client.on('answered', () => events.push('answered'));

			const first = await ring();
			first.simulateAccepted();
			(client as any).callStateStore.addTranscription({ originator: 'bot', messages: [{ text: 'hi' }] });
			first.simulateEnded();
			const firstUA = lastUA();
			expect(firstUA.stop).toHaveBeenCalled();
			expect(client.isConnected()).toBe(false);

			const statuses: string[] = [];
			client.subscribe((s) => statuses.push(s.status));
			const second = await ring();
			expect(lastUA()).not.toBe(firstUA);
			expect(ua.instances).toHaveLength(2);
			expect(client.getState().transcript).toEqual([]);
			second.simulateAccepted();

			expect(events).toEqual(['ringing', 'answered', 'ringing', 'answered']);
			expect(statuses.filter((s, i) => s !== statuses[i - 1])).toEqual(['connecting', 'ringing', 'answered']);
			expect(client.getState().status).toBe('answered');
		});

		it('connect() from a stateChanged listener on ended is not aborted by the auto-disconnect', async () => {
			create({ disconnectAfterCall: true });
			const first = await ring();
			let next: Promise<void> | null = null;
			client.subscribe((s) => {
				if (s.status === 'ended' && !next) next = client.connect();
			});

			first.simulateEnded();
			expect(next).not.toBeNull();
			await vi.advanceTimersByTimeAsync(20);
			await next;

			expect(ua.instances).toHaveLength(2);
			expect(client.isConnected()).toBe(true);
			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);
			expect(client.getState().status).toBe('ringing');
		});

		it('keeps the UA after a call without disconnectAfterCall', async () => {
			create();
			const session = await ring();
			session.simulateEnded();

			expect(lastUA().stop).not.toHaveBeenCalled();
			expect(client.isConnected()).toBe(true);
		});

		it('connect while in a call returns the in-flight promise', async () => {
			create();
			const a = client.connect();
			const b = client.connect();
			expect(b).toBe(a);
			await vi.advanceTimersByTimeAsync(20);
			await Promise.all([a, b]);

			expect(ua.instances).toHaveLength(1);
		});

		it('startCall on a connected client resets state like a new call', async () => {
			create();
			const first = await ring();
			first.simulateAccepted();
			(client as any).callStateStore.addTranscription({ originator: 'bot', messages: [{ text: 'hi' }] });
			first.simulateEnded();
			expect(client.getState().status).toBe('ended');

			const statuses: string[] = [];
			client.subscribe((s) => statuses.push(s.status));
			await client.startCall();

			expect(statuses[0]).toBe('connecting');
			expect(client.getState()).toMatchObject({ endInfo: null, transcript: [], session: null });
			await vi.advanceTimersByTimeAsync(20);
			expect(client.getState().status).toBe('ringing');
			expect(ua.instances).toHaveLength(1);
		});

		it('connect after a call reuses a still-connected UA', async () => {
			create();
			const first = await ring();
			first.simulateEnded();

			await client.connect();
			expect(client.getState().status).toBe('connecting');
			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);

			expect(ua.instances).toHaveLength(1);
			expect(client.getState().status).toBe('ringing');
		});

		it('startCall that JsSIP rejects fails the call with Internal Error', async () => {
			create();
			await connect();
			lastUA().call.mockImplementation(() => {
				throw new Error('Invalid target');
			});

			await expect(client.startCall()).rejects.toThrow('Failed to start call: Invalid target');

			expect(client.getState().status).toBe('failed');
			expect(client.getState().endInfo).toEqual({ originator: 'local', cause: 'Internal Error', description: 'Invalid target', reason: null });
			await vi.advanceTimersByTimeAsync(20_000);
			expect(client.getState().endInfo?.cause).toBe('Internal Error');
		});

		it('startCall is a no-op while a session is live', async () => {
			create();
			await ring();
			const calls = lastUA().call.mock.calls.length;

			await client.startCall();

			expect(lastUA().call.mock.calls.length).toBe(calls);
			expect(client.getState().status).toBe('ringing');
		});

		it('ignores end and mute events from a previous session', async () => {
			create();
			const first = await ring();
			first.simulateAccepted();
			first.simulateEnded();

			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);
			const second = lastUA().getLastSession();
			expect(second).not.toBe(first);
			second.simulateAccepted();

			first.emit('muted');
			first.simulateFailed();
			first.simulateEnded();

			expect(client.getState().status).toBe('answered');
			expect(client.getState().muted).toBe(false);
			second.emit('muted');
			expect(client.getState().muted).toBe(true);
		});
	});

	describe('call ticket (Voice Gateway FedRAMP profile)', () => {
		const runtimeConfig = (sipInfo: Record<string, unknown>) => ({
			...mockEndpointConfig,
			endpointSettings: {
				...mockEndpointConfig.endpointSettings,
				endpointId: 'endpoint-1',
				sipConnectivityInfo: { wsUri: 'wss://sip.example.com:8443', ...sipInfo },
			},
		});
		const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });

		/** Like service-endpoint: a runtime endpoint mints a fresh ticket only for a handshake with ?userId=. */
		const ticketingEndpoint = (sub?: string) => {
			let issued = 0;
			global.fetch = vi.fn(async (url: string) => {
				const userId = new URL(url).searchParams.get('userId');
				return ok(userId === null ? runtimeConfig({}) : runtimeConfig({ callTicket: `ticket-${++issued}`, userId: sub ?? userId }));
			}) as any;
		};
		const fetchedUserIds = () => vi.mocked(fetch).mock.calls.map(([url]) => new URL(url as string).searchParams.get('userId'));
		const sentTickets = () =>
			ua.instances.flatMap((u) => u.call.mock.calls.map(([, opts]: any) => opts.extraHeaders.find((h: string) => h.startsWith('X-VG-Call-Ticket'))));

		it('connect() fetches a ticket with ?userId= and the INVITE carries it; loadConfig() mints none', async () => {
			ticketingEndpoint();
			create();
			await client.loadConfig();
			expect(fetchedUserIds()).toEqual([null]);

			await ring();

			expect(fetchedUserIds()).toEqual([null, 'test-user-123']);
			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1']);
		});

		it('calls as the userId the ticket is bound to, because Voice Gateway refuses any other From user', async () => {
			ticketingEndpoint('stored-test-caller');
			create();

			await ring();

			expect(lastUA().config.uri).toBe('sip:stored-test-caller@sip.example.com');
		});

		it('fetches a fresh ticket for each call on a reused UA, because a ticket is single use', async () => {
			ticketingEndpoint('stored-test-caller');
			create();
			(await ring()).simulateEnded();

			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);

			expect(ua.instances).toHaveLength(1);
			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1', 'X-VG-Call-Ticket: ticket-2']);
			// The second ticket is asked for the userId the UA already calls as
			expect(fetchedUserIds()).toEqual([null, 'test-user-123', 'stored-test-caller']);
			expect(client.getState().status).toBe('ringing');
		});

		it('fails a call on a reused UA with CONFIG_FETCH_FAILED when its ticket is bound to another userId than the UA calls as', async () => {
			const subs = ['caller-a', 'caller-b'];
			let issued = 0;
			global.fetch = vi.fn(async (url: string) =>
				new URL(url).searchParams.has('userId') ? ok(runtimeConfig({ callTicket: `ticket-${++issued}`, userId: subs[issued - 1] })) : ok(runtimeConfig({}))
			) as any;
			create();
			(await ring()).simulateEnded();

			await expect(client.startCall()).rejects.toThrow('Failed to start call: Call ticket is bound to userId caller-b, but this connection calls as caller-a');

			expect(client.getState()).toMatchObject({ status: 'failed', endInfo: { cause: 'CONFIG_FETCH_FAILED' } });
			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1']);
		});

		it('fetches a fresh ticket for each connect with disconnectAfterCall', async () => {
			ticketingEndpoint();
			create({ disconnectAfterCall: true });
			(await ring()).simulateEnded();

			await ring();

			expect(ua.instances).toHaveLength(2);
			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1', 'X-VG-Call-Ticket: ticket-2']);
		});

		it('fetches a fresh ticket when startCall() comes more than 100 s after connect(), because a ticket expires after 120 s', async () => {
			ticketingEndpoint();
			// Without a setup timer, nothing tears the connected UA down while it waits
			create({ callSetupTimeoutMs: undefined });
			await connect();

			await vi.advanceTimersByTimeAsync(100_001);
			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);

			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-2']);
			expect(client.getState().status).toBe('ringing');
		});

		it('uses the ticket from connect() when startCall() follows within 100 s', async () => {
			ticketingEndpoint();
			create({ callSetupTimeoutMs: undefined });
			await connect();

			await vi.advanceTimersByTimeAsync(99_000);
			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);

			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1']);
		});

		it('places one INVITE when startCall() is called again while the ticket is in flight', async () => {
			ticketingEndpoint();
			create();
			(await ring()).simulateEnded();

			const a = client.startCall();
			const b = client.startCall();
			await Promise.all([a, b]);
			await vi.advanceTimersByTimeAsync(20);

			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1', 'X-VG-Call-Ticket: ticket-2']);
		});

		it('dials nothing when endCall() lands while the ticket for a reused UA is in flight', async () => {
			ticketingEndpoint();
			create();
			(await ring()).simulateEnded();
			let release!: () => void;
			const answered = vi.mocked(fetch).getMockImplementation() as (url: string) => Promise<unknown>;
			global.fetch = vi.fn((url: string) => new Promise((resolve) => (release = () => resolve(answered(url))))) as any;

			const call = client.startCall();
			const settled = expect(call).rejects.toThrow('Failed to start call: Canceled');
			await client.endCall();
			release();
			await settled;

			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1']);
			expect(client.getState().endInfo?.cause).toBe('Canceled');
		});

		it('dials a new call when connect() and startCall() follow an endCall() that landed while a ticket was in flight', async () => {
			ticketingEndpoint();
			create();
			(await ring()).simulateEnded();
			let release!: () => void;
			const answered = vi.mocked(fetch).getMockImplementation() as (url: string) => Promise<unknown>;
			vi.mocked(fetch).mockImplementationOnce(((url: string) => new Promise((resolve) => (release = () => resolve(answered(url))))) as any);

			const cancelled = client.startCall();
			const settled = expect(cancelled).rejects.toThrow('Failed to start call: Canceled');
			await client.endCall();
			await connect();
			await client.startCall();
			await vi.advanceTimersByTimeAsync(20);
			release();
			await settled;

			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1', 'X-VG-Call-Ticket: ticket-2']);
			expect(client.getState().status).toBe('ringing');
		});

		it('fails the connect with CONFIG_FETCH_FAILED and opens no socket when the ticket is refused (429)', async () => {
			global.fetch = vi.fn(async (url: string) =>
				new URL(url).searchParams.has('userId') ? { ok: false, status: 429, statusText: 'Too Many Requests' } : ok(runtimeConfig({}))
			) as any;
			create();

			await expect(client.connect()).rejects.toThrow(/^Failed to connect: Call ticket fetch failed/);

			expect(client.getState()).toMatchObject({ status: 'failed', endInfo: { cause: 'CONFIG_FETCH_FAILED' } });
			expect(ua.instances).toHaveLength(0);
		});

		it('fails a call on a reused UA with CONFIG_FETCH_FAILED when its ticket is refused, and keeps the UA', async () => {
			ticketingEndpoint();
			create();
			(await ring()).simulateEnded();
			global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 429, statusText: 'Too Many Requests' });

			await expect(client.startCall()).rejects.toThrow(/^Failed to start call: Call ticket fetch failed/);

			expect(client.getState()).toMatchObject({ status: 'failed', endInfo: { cause: 'CONFIG_FETCH_FAILED' } });
			expect(sentTickets()).toEqual(['X-VG-Call-Ticket: ticket-1']);
			expect(client.isConnected()).toBe(true);
		});

		it('fetches no ticket for a legacy endpoint', async () => {
			create();
			const session = await ring();
			session.simulateEnded();
			await client.startCall();

			expect(fetch).toHaveBeenCalledTimes(1);
			expect(sentTickets()).toEqual([undefined, undefined]);
		});
	});

	describe('connect failures', () => {
		it('connect with invalid SIP config fails with CONFIG_INVALID', async () => {
			respondWith({
				...mockEndpointConfig,
				endpointSettings: {
					...mockEndpointConfig.endpointSettings,
					sipConnectivityInfo: { wsUri: 'wss://sip.example.com:8443' },
				},
			});
			create();

			await expect(client.connect()).rejects.toThrow(/^Failed to connect: Invalid endpoint configuration/);

			expect(client.getState().status).toBe('failed');
			expect(client.getState().endInfo).toEqual({ originator: null, cause: 'CONFIG_INVALID', description: null, reason: null });
		});

		it('a cleartext ws:// URI fails with Connection Error and never opens a socket', async () => {
			const info = mockEndpointConfig.endpointSettings.sipConnectivityInfo;
			respondWith({
				...mockEndpointConfig,
				endpointSettings: {
					...mockEndpointConfig.endpointSettings,
					sipConnectivityInfo: { ...info, wsUri: 'ws://sip.example.com:8080' },
				},
			});
			create();

			await expect(client.connect()).rejects.toThrow(/wss/);

			expect(client.getState().status).toBe('failed');
			expect(client.getState().endInfo.cause).toBe('Connection Error');
			expect(client.isConnected()).toBe(false);
		});

		it('fetch failure fails with CONFIG_FETCH_FAILED', async () => {
			global.fetch = vi.fn().mockResolvedValue(mockFetchResponses.serverError);
			create();

			await expect(client.connect()).rejects.toThrow(/^Failed to connect:/);

			expect(client.getState().endInfo).toEqual({ originator: null, cause: 'CONFIG_FETCH_FAILED', description: null, reason: null });
		});

		it('inactive widget fails with WIDGET_INACTIVE', async () => {
			respondWith({
				...mockEndpointConfig,
				endpointSettings: {
					...mockEndpointConfig.endpointSettings,
					webrtcWidgetConfig: { active: false },
				},
			});
			create();

			await expect(client.connect()).rejects.toThrow(/^Failed to connect: WebRTC widget is not active/);

			expect(client.getState().endInfo).toEqual({ originator: null, cause: 'WIDGET_INACTIVE', description: null, reason: null });
			expect(ua.instances).toHaveLength(0);
		});

		it('a connect that never completes times out with Connection Error without a setup timer', async () => {
			ua.hangConnect = true;
			create({ callSetupTimeoutMs: 0 });

			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/^Failed to connect/);
			await vi.advanceTimersByTimeAsync(15_100);
			await settled;

			expect(client.getState().status).toBe('failed');
			expect(client.getState().endInfo?.cause).toBe('Connection Error');
		});

		it('connect resolves on the WebSocket connecting without a REGISTER', async () => {
			create();
			await connect();

			expect(client.isConnected()).toBe(true);
			expect(lastUA().config.register).toBe(false);
		});

		it('stops the UA after a failed connect so setUserId and reconnect work', async () => {
			ua.hangConnect = true;
			create();
			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/Failed to connect/);
			await vi.advanceTimersByTimeAsync(15_100);
			await settled;

			expect(lastUA().stop).toHaveBeenCalled();
			expect(() => client.setUserId('webrtc-retry')).not.toThrow();

			ua.hangConnect = false;
			await connect();
			expect(client.isConnected()).toBe(true);
			expect(lastUA().config.uri).toBe('sip:webrtc-retry@sip.example.com');
		});

		it('an abort after the UA wait settled leaves the client disconnected', async () => {
			create();
			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/^Failed to connect: Canceled/);
			while (ua.instances.length === 0) await vi.advanceTimersByTimeAsync(0);
			// Runs after SipManager's handler resolved the wait, before connect's continuation
			lastUA().on('connected', () => {
				queueMicrotask(() => queueMicrotask(() => void client.endCall()));
			});

			await vi.advanceTimersByTimeAsync(20);

			await settled;
			expect((client as any).isInitialized).toBe(false);
			expect(client.isConnected()).toBe(false);
			expect(client.getState().endInfo?.cause).toBe('Canceled');
		});

		it.each([
			['disconnect', () => client.disconnect()],
			['endCall', () => client.endCall()],
		])('%s right after connect with a cached config starts no UA', async (_name, cancel) => {
			create();
			await client.loadConfig();
			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/^Failed to connect/);
			void cancel();

			await vi.advanceTimersByTimeAsync(100);
			await settled;

			expect(ua.instances.every((instance) => instance.start.mock.calls.length === 0)).toBe(true);
			expect((client as any).sipManager.getUserAgent()).toBeNull();
			expect(client.isConnected()).toBe(false);
			expect(client.getState().status).toBe('ended');
			expect(client.getState().endInfo?.cause).toBe('Canceled');
			expect(() => client.setUserId('webrtc-after-cancel')).not.toThrow();
		});

		it('setUserId throws while connect() is fetching the config, and works after it fails', async () => {
			let rejectFetch!: (error: Error) => void;
			global.fetch = vi.fn(() => new Promise((_, reject) => (rejectFetch = reject))) as any;
			create();
			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/^Failed to connect/);

			expect((client as any).sipManager.getUserAgent()).toBeNull();
			expect(() => client.setUserId('webrtc-during-fetch')).toThrow('Cannot change userId while connecting');

			rejectFetch(new Error('offline'));
			await settled;
			expect(() => client.setUserId('webrtc-after-failure')).not.toThrow();
		});

		it('setUserId works again after a connect cancelled during the config fetch', async () => {
			global.fetch = vi.fn(() => new Promise(() => undefined)) as any;
			create();
			const p = client.connect();
			const settled = expect(p).rejects.toThrow(/^Failed to connect: Canceled/);
			expect(() => client.setUserId('x')).toThrow('Cannot change userId while connecting');

			await client.endCall();
			await settled;
			expect(() => client.setUserId('x')).not.toThrow();
		});

		it('disconnect stops a UA left behind while connecting', async () => {
			create();
			const p = client.connect();
			p.catch(() => undefined);
			await vi.advanceTimersByTimeAsync(0);
			await vi.advanceTimersByTimeAsync(0);
			expect(ua.instances).toHaveLength(1);

			await client.disconnect();

			expect(lastUA().stop).toHaveBeenCalled();
			await expect(p).rejects.toThrow(/Failed to connect/);
			expect(() => client.setUserId('x')).not.toThrow();
		});
	});
});
