/**
 * Unit tests for SipManager
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SipManager } from '../../SipManager.js';
import { COGNIGY_WEBRTC_EVENTS } from '../../utils/events.js';

// Mock the jssip module
vi.mock('jssip', async () => {
	const { MockUASpy, MockWebSocketInterfaceSpy } = await import('../mocks/jssip.js');
	return {
		UA: MockUASpy,
		WebSocketInterface: MockWebSocketInterfaceSpy,
	};
});

import type { MockUA as MockUAType } from '../mocks/jssip.js';
import { MockUASpy, MockWebSocketInterfaceSpy, type MockUA } from '../mocks/jssip.js';

describe('SipManager', () => {
	let sipManager: SipManager;
	let mockUA: MockUAType;

	const mockClientConfig = {
		fullUsername: 'test@example.com',
		password: 'password123',
		username: 'test',
	};

	const mockSettings = {
		wsUri: 'wss://example.com:8443',
	};

	beforeEach(() => {
		sipManager = new SipManager();
		vi.clearAllMocks();
	});

	afterEach(() => {
		sipManager.destroy();
	});

	describe('constructor', () => {
		it('should create SipManager instance', () => {
			expect(sipManager).toBeInstanceOf(SipManager);
			expect(sipManager.isConnected()).toBe(false);
			expect(sipManager.isRegistered()).toBe(false);
		});
	});

	describe('initialize', () => {
		it('should initialize SIP user agent with correct configuration', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			
			expect(MockWebSocketInterfaceSpy).toHaveBeenCalledWith(mockSettings.wsUri);
			expect(MockUASpy).toHaveBeenCalledWith({
				uri: `sip:${mockClientConfig.fullUsername}`,
				password: mockClientConfig.password,
				authorization_user: mockClientConfig.username,
				sockets: expect.any(Array),
				register: false,
			});
		});

		it.each(['ws://example.com:8080', 'http://example.com', 'https://example.com'])(
			'rejects a non-wss URI (%s)',
			(wsUri) => {
				expect(() => sipManager.initialize(mockClientConfig, { ...mockSettings, wsUri })).toThrow(/wss/);
				expect(MockWebSocketInterfaceSpy).not.toHaveBeenCalled();
				expect(MockUASpy).not.toHaveBeenCalled();
			},
		);

		it('accepts wss regardless of scheme case', () => {
			expect(() =>
				sipManager.initialize(mockClientConfig, { ...mockSettings, wsUri: 'WSS://example.com:8443' }),
			).not.toThrow();
		});

		it('does not log the SIP password', () => {
			const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
			try {
				sipManager.initialize(mockClientConfig, mockSettings);
				expect(log).toHaveBeenCalled();
				expect(JSON.stringify(log.mock.calls)).not.toContain(mockClientConfig.password);
			} finally {
				log.mockRestore();
			}
		});

		it('should stop existing UA before initializing new one', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			const firstUA = sipManager.getUserAgent();

			sipManager.initialize(mockClientConfig, mockSettings);

			expect(firstUA?.stop).toHaveBeenCalled();
		});

		it('should set up event handlers', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;

			expect(mockUA.listenerCount('connecting')).toBeGreaterThan(0);
			expect(mockUA.listenerCount('connected')).toBeGreaterThan(0);
			expect(mockUA.listenerCount('disconnected')).toBeGreaterThan(0);
			expect(mockUA.listenerCount('registered')).toBeGreaterThan(0);
			expect(mockUA.listenerCount('newRTCSession')).toBeGreaterThan(0);
		});
	});

	describe('start', () => {
		it('should start the SIP user agent', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;

			sipManager.start();

			expect(mockUA.start).toHaveBeenCalled();
		});

		it('should throw error if not initialized', () => {
			expect(() => sipManager.start()).toThrow('SIP manager not initialized');
		});

		it('should update state on connection events', async () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;

			const connectingSpy = vi.fn();
			const connectedSpy = vi.fn();
			const registeredSpy = vi.fn();

			sipManager.on('connecting', connectingSpy);
			sipManager.on(COGNIGY_WEBRTC_EVENTS.CONNECTED, connectedSpy);
			sipManager.on(COGNIGY_WEBRTC_EVENTS.REGISTERED, registeredSpy);

			sipManager.start();

			// Wait for async events
			await new Promise(resolve => setTimeout(resolve, 50));

			expect(connectingSpy).toHaveBeenCalled();
			expect(connectedSpy).toHaveBeenCalled();
			expect(registeredSpy).not.toHaveBeenCalled();
			expect(sipManager.isConnected()).toBe(true);
			expect(sipManager.isRegistered()).toBe(false);
		});
	});

	describe('stop', () => {
		it('should stop the SIP user agent', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;

			sipManager.stop();

			expect(mockUA.stop).toHaveBeenCalled();
			expect(sipManager.getUserAgent()).toBeNull();
			expect(sipManager.isConnected()).toBe(false);
			expect(sipManager.isRegistered()).toBe(false);
		});

		it('ignores events from a UA it already stopped', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			const oldUA = sipManager.getUserAgent() as unknown as MockUA;
			sipManager.stop();
			sipManager.initialize(mockClientConfig, mockSettings);
			const newUA = sipManager.getUserAgent() as unknown as MockUA;
			newUA.emit('connected');
			newUA.emit('registered');
			const disconnected = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.DISCONNECTED, disconnected);

			// JsSIP emits disconnected once the stopped UA's socket closes
			oldUA.emit('disconnected', { code: 1000 });

			expect(disconnected).not.toHaveBeenCalled();
			expect(sipManager.isConnected()).toBe(true);
			expect(sipManager.isRegistered()).toBe(true);
		});

		it('still forwards a stopped UA\'s disconnected while no newer UA exists', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			const oldUA = sipManager.getUserAgent() as unknown as MockUA;
			oldUA.emit('connected');
			sipManager.stop();
			const disconnected = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.DISCONNECTED, disconnected);
			const stateBefore = sipManager.getState();

			oldUA.emit('disconnected', { code: 1000, reason: 'Normal' });
			oldUA.emit('registered');

			expect(disconnected).toHaveBeenCalledWith({ code: 1000, reason: 'Normal' });
			expect(sipManager.getState()).toEqual(stateBefore);
		});

		it('drops a stopped UA\'s session and registration events even with no newer UA', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			const oldUA = sipManager.getUserAgent() as unknown as MockUA;
			sipManager.stop();
			const spy = vi.fn();
			for (const event of ['connecting', 'connected', 'registered', 'newRTCSession', 'registrationFailed', 'error']) {
				sipManager.on(event, () => spy(event));
			}

			oldUA.emit('connecting');
			oldUA.emit('connected');
			oldUA.emit('registered');
			oldUA.emit('newRTCSession', { session: { data: {} } });
			oldUA.emit('registrationFailed', { cause: 'Connection Error' });

			expect(spy).not.toHaveBeenCalled();
		});

		it('should handle stop when not initialized', () => {
			expect(() => sipManager.stop()).not.toThrow();
		});
	});

	describe('call', () => {
		beforeEach(() => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			// Simulate registered state
			sipManager.start();
		});

		it('should make a call with correct parameters', async() => {
			const number = 'app-12345';
			const originalNumber = '12345';
			await new Promise(resolve => setTimeout(resolve, 20));
			sipManager.call(number, originalNumber);

			expect(mockUA.call).toHaveBeenCalledWith(number, {
				data: {
					originalNumber,
					sessionId: expect.any(String),
				},
				mediaConstraints: { audio: true, video: false },
				extraHeaders: ['X-VG-CALL-CLIENT: click-to-call-sdk'],
				pcConfig: undefined,
			});
		});

		it('should use number as originalNumber if not provided', async() => {
			const number = 'app-12345';
			await new Promise(resolve => setTimeout(resolve, 20));

			sipManager.call(number);

			expect(mockUA.call).toHaveBeenCalledWith(number, expect.objectContaining({
				data: expect.objectContaining({
					originalNumber: number,
				}),
			}));
		});

		it('should throw error if not initialized', () => {
			sipManager.stop();
			expect(() => sipManager.call('123')).toThrow('SIP manager not initialized');
		});

		it('should dial even when not registered (JsSIP handles auth and reconnects)', () => {
			(sipManager as any).state.registered = false;

			expect(() => sipManager.call('123')).not.toThrow();
			expect(mockUA.call).toHaveBeenCalledTimes(1);
		});

		it('should emit error event on call failure', async() => {
			await new Promise(resolve => setTimeout(resolve, 20));
			const errorSpy = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.ERROR, errorSpy);

			mockUA.call.mockImplementation(() => {
				throw new Error('Call failed');
			});

			expect(() => sipManager.call('123')).toThrow('Call failed');
			expect(errorSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					message: expect.stringContaining('Failed to make call'),
				})
			);
		});
	});

	describe('identity headers', () => {
		afterEach(() => {
			sipManager.destroy();
		});

		const startAndRegister = async () => {
			sipManager.start();
			await new Promise(resolve => setTimeout(resolve, 20));
		};

		it('calls without identity headers when no organisationId/projectId is declared (legacy endpoint)', async () => {
			sipManager = new SipManager();
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await startAndRegister();

			sipManager.call('app-123');

			expect(mockUA.call).toHaveBeenCalledWith('app-123', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: click-to-call-sdk'],
			}));
		});

		it('sends a custom X-VG-CALL-CLIENT header when configured', async () => {
			sipManager = new SipManager();
			sipManager.setCallClient('interaction-panel');
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await startAndRegister();

			sipManager.call('app-123');

			expect(mockUA.call).toHaveBeenCalledWith('app-123', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: interaction-panel'],
			}));
		});

		it('sanitizes control characters and falls back to default when callClient is blank', async () => {
			sipManager = new SipManager();
			sipManager.setCallClient('  interaction-panel\r\nX-Injected: bad  ');
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await startAndRegister();

			sipManager.call('app-123');

			expect(mockUA.call).toHaveBeenCalledWith('app-123', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: interaction-panelX-Injected: bad'],
			}));

			sipManager.setCallClient('   \r\n  ');
			sipManager.call('app-123');

			expect(mockUA.call).toHaveBeenLastCalledWith('app-123', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: click-to-call-sdk'],
			}));
		});

		it('announces the realtime transcript contract only when asked to', async () => {
			sipManager = new SipManager();
			sipManager.setRealtimeTranscription(true);
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await startAndRegister();

			sipManager.call('app-123');

			expect(mockUA.call).toHaveBeenCalledWith('app-123', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: click-to-call-sdk', 'X-VG-C2C-Transcript: 2'],
			}));
		});

		it('declares X-Organisation-Id/X-Project-Id/X-Endpoint-Id when all three are known', async () => {
			sipManager = new SipManager();
			sipManager.initialize(
				{ ...mockClientConfig, organisationId: 'org-1', projectId: 'proj-1', endpointId: 'endpoint-1' },
				mockSettings
			);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await startAndRegister();

			sipManager.call('endpoint-1');

			expect(mockUA.call).toHaveBeenCalledWith('endpoint-1', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: click-to-call-sdk', 'X-Organisation-Id: org-1', 'X-Project-Id: proj-1', 'X-Endpoint-Id: endpoint-1'],
			}));
		});

		it('omits X-Endpoint-Id when only organisationId/projectId are known', async () => {
			sipManager = new SipManager();
			sipManager.initialize(
				{ ...mockClientConfig, organisationId: 'org-1', projectId: 'proj-1' },
				mockSettings
			);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await startAndRegister();

			sipManager.call('app-123');

			expect(mockUA.call).toHaveBeenCalledWith('app-123', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: click-to-call-sdk', 'X-Organisation-Id: org-1', 'X-Project-Id: proj-1'],
			}));
		});

		it('does not register but keeps the realm credentials for the INVITE challenge on a legacy endpoint', () => {
			sipManager = new SipManager();
			sipManager.initialize(mockClientConfig, mockSettings);

			expect(MockUASpy).toHaveBeenCalledWith(expect.objectContaining({
				uri: 'sip:test@example.com',
				password: 'password123',
				authorization_user: 'test',
				register: false,
			}));
		});

		it('does not register and uses userId with the wsUri host for a runtime endpoint', async () => {
			sipManager = new SipManager();
			sipManager.initialize(
				{ ...mockClientConfig, userId: 'webrtc-sdk-demo-abc', organisationId: 'org-1', projectId: 'proj-1', endpointId: 'endpoint-1' },
				mockSettings
			);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;

			const config = MockUASpy.mock.calls[0][0];
			expect(config).toMatchObject({ uri: 'sip:webrtc-sdk-demo-abc@example.com', register: false });
			expect(config).not.toHaveProperty('password');
			expect(config).not.toHaveProperty('authorization_user');

			await startAndRegister();
			expect(sipManager.isRegistered()).toBe(false);
			expect(() => sipManager.call('endpoint-1')).not.toThrow();
		});

		it('falls back to anonymous when a runtime endpoint has no userId', () => {
			sipManager = new SipManager();
			sipManager.initialize(
				{ ...mockClientConfig, organisationId: 'org-1', projectId: 'proj-1', endpointId: 'endpoint-1' },
				mockSettings
			);

			expect(MockUASpy).toHaveBeenCalledWith(expect.objectContaining({ uri: 'sip:anonymous@example.com' }));
		});

		it('sends no identity headers when only one of organisationId/projectId is known', async () => {
			sipManager = new SipManager();
			sipManager.initialize({ ...mockClientConfig, organisationId: 'org-1' }, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await startAndRegister();

			sipManager.call('app-123');

			expect(mockUA.call).toHaveBeenCalledWith('app-123', expect.objectContaining({
				extraHeaders: ['X-VG-CALL-CLIENT: click-to-call-sdk'],
			}));
		});
	});

	describe('newRTCSession handling', () => {
		beforeEach(() => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
		});

		it('should handle new RTC session and set up sendInfo override', async () => {
			const sessionCreatedSpy = vi.fn();
			const infoSentSpy = vi.fn();
			await sipManager.start();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.SESSION_CREATED, sessionCreatedSpy);
			sipManager.on(COGNIGY_WEBRTC_EVENTS.INFO_SENT, infoSentSpy);
			await new Promise(resolve => setTimeout(resolve, 20));

			sipManager.call('app-12345');

			// Wait for async session creation
			await new Promise(resolve => setTimeout(resolve, 20));

			const session = mockUA.getLastSession();
			expect(sessionCreatedSpy).toHaveBeenCalledWith(session);

			// Test sendInfo override
			session.sendInfo('test message', { key: 'value' });
			expect(infoSentSpy).toHaveBeenCalledWith('test message', { key: 'value' });
		});

		it('should add session ID to session data', async () => {
			await sipManager.start();
			await new Promise(resolve => setTimeout(resolve, 20));
			sipManager.call('app-12345');

			await new Promise(resolve => setTimeout(resolve, 20));

			const session = mockUA.getLastSession();
			expect(session.data.sessionId).toBeDefined();
			expect(typeof session.data.sessionId).toBe('string');
		});
	});

	describe('state management', () => {
		beforeEach(() => {
			sipManager.initialize(mockClientConfig, mockSettings);
		});

		it('should return current state', () => {
			const state = sipManager.getState();

			expect(state).toEqual({
				ua: expect.anything(),
				connected: false,
				registered: false,
				connecting: false,
			});
		});

		it('should update state on connection events', async () => {
			sipManager.start();

			await new Promise(resolve => setTimeout(resolve, 50));

			const state = sipManager.getState();
			expect(state.connected).toBe(true);
			expect(state.registered).toBe(false);
			expect(state.connecting).toBe(false);
		});
	});

	describe('error handling', () => {
		it('should emit error on registration failure', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;

			const errorSpy = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.ERROR, errorSpy);

			mockUA.emit('registrationFailed', { cause: 'Authentication failed' });

			expect(errorSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					message: 'Registration failed: Authentication failed',
				})
			);
		});

		it('emits registrationFailed with only cause and response status', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			const spy = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.REGISTRATION_FAILED, spy);
			sipManager.on(COGNIGY_WEBRTC_EVENTS.ERROR, () => {});

			mockUA.emit('registrationFailed', {
				cause: 'Rejected',
				response: { status_code: 403, reason_phrase: 'Forbidden', headers: {}, data: 'raw' },
			});

			expect(spy).toHaveBeenCalledWith({
				cause: 'Rejected',
				response: { status_code: 403, reason_phrase: 'Forbidden' },
			});
		});

		it('emits registrationFailed without response when JsSIP gives none', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			const spy = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.REGISTRATION_FAILED, spy);
			sipManager.on(COGNIGY_WEBRTC_EVENTS.ERROR, () => {});

			mockUA.emit('registrationFailed', { cause: 'Connection Error' });

			expect(spy).toHaveBeenCalledWith({ cause: 'Connection Error' });
		});

		it('emits disconnected with only code and reason', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			const spy = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.DISCONNECTED, spy);

			mockUA.emit('disconnected', { code: 1006, reason: 'gone', socket: {} });

			expect(spy).toHaveBeenCalledWith({ code: 1006, reason: 'gone' });
		});

		it('should handle sendInfo errors gracefully', async () => {
			await sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;
			await sipManager.start();
			await new Promise(resolve => setTimeout(resolve, 20));
			const errorSpy = vi.fn();
			sipManager.on(COGNIGY_WEBRTC_EVENTS.ERROR, errorSpy);

			const originalCall = mockUA.call;
			mockUA.call = vi.fn().mockImplementation((target: string, options?: any) => {
				const session = originalCall.call(mockUA, target, options);
				session.sendInfo = vi.fn().mockImplementation(() => {
					throw new Error('SendInfo failed');
				});
				return session;
			});

			await sipManager.call('app-12345');
			await new Promise(resolve => setTimeout(resolve, 20));

			const session = mockUA.getLastSession();

			session.sendInfo('test', {});

			expect(errorSpy).toHaveBeenCalledWith(
				expect.objectContaining({
					message: expect.stringContaining('Failed to send info'),
				})
			);

			// Restore the original call method
			mockUA.call = originalCall;
		});
	});

	describe('destroy', () => {
		it('should clean up resources', () => {
			sipManager.initialize(mockClientConfig, mockSettings);
			mockUA = sipManager.getUserAgent() as unknown as MockUA;

			sipManager.destroy();

			expect(mockUA.stop).toHaveBeenCalled();
			expect(sipManager.getUserAgent()).toBeNull();
			expect(sipManager.listenerCount('connecting')).toBe(0);
		});
	});
});
