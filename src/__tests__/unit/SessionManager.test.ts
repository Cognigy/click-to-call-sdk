/**
 * Unit tests for SessionManager
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionManager } from '../../SessionManager.js';
import { COGNIGY_WEBRTC_EVENTS } from '../../utils/events.js';
import { MockRTCSession } from '../mocks/jssip.js';

vi.mock('jssip', async () => {
	const { MockUA, MockWebSocketInterface, MockGrammar } = await import('../mocks/jssip.js');
	return {
		UA: MockUA,
		WebSocketInterface: MockWebSocketInterface,
		Grammar: MockGrammar,
	};
});

describe('SessionManager', () => {
	let sessionManager: SessionManager;
	let rtcSession: MockRTCSession;

	beforeEach(() => {
		sessionManager = new SessionManager();
		rtcSession = new MockRTCSession();
		const sessionId = sessionManager.createSession(rtcSession as any);
		sessionManager.setActiveSession(sessionId);
	});

	afterEach(() => {
		sessionManager.destroy();
	});

	describe('sendDTMF', () => {
		it('sends tones on an established session and emits dtmfSent', () => {
			const dtmfSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.DTMF_SENT, dtmfSpy);

			sessionManager.sendDTMF('1#');

			expect(rtcSession.sendDTMF).toHaveBeenCalledWith('1#', undefined);
			expect(dtmfSpy).toHaveBeenCalledWith('1#');
		});

		it('emits numeric tones as a string', () => {
			const dtmfSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.DTMF_SENT, dtmfSpy);

			sessionManager.sendDTMF(42);

			expect(rtcSession.sendDTMF).toHaveBeenCalledWith('42', undefined);
			expect(dtmfSpy).toHaveBeenCalledWith('42');
		});

		it('passes options through to JsSIP', () => {
			const options = { duration: 200, interToneGap: 100, transportType: 'RFC2833' as const };

			sessionManager.sendDTMF('5', options);

			expect(rtcSession.sendDTMF).toHaveBeenCalledWith('5', options);
		});

		it('throws when the session is not established', () => {
			rtcSession.isEstablished.mockReturnValue(false);
			const dtmfSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.DTMF_SENT, dtmfSpy);

			expect(() => sessionManager.sendDTMF('1')).toThrow('No active session to send DTMF');
			expect(rtcSession.sendDTMF).not.toHaveBeenCalled();
			expect(dtmfSpy).not.toHaveBeenCalled();
		});

		it('throws when there is no active session', () => {
			const emptyManager = new SessionManager();

			expect(() => emptyManager.sendDTMF('1')).toThrow('No active session to send DTMF');

			emptyManager.destroy();
		});

		it('does not emit dtmfSent when JsSIP rejects the tones', () => {
			rtcSession.sendDTMF.mockImplementation(() => {
				throw new TypeError('Invalid tones: x');
			});
			const dtmfSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.DTMF_SENT, dtmfSpy);

			expect(() => sessionManager.sendDTMF('x')).toThrow('Invalid tones: x');
			expect(dtmfSpy).not.toHaveBeenCalled();
		});
	});
	describe('realtime transcription (_transcription_v2)', () => {
		const info = (body: unknown) => ({ originator: 'remote', info: { body: JSON.stringify(body) } });
		const handle = (data: unknown) => (sessionManager as any).handleNewInfo('session-1', data);

		it('emits transcriptionUpdate for a snapshot, and neither transcription nor infoReceived', () => {
			const update = vi.fn();
			const line = vi.fn();
			const raw = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION_UPDATE, update);
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION, line);
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.INFO_RECEIVED, raw);

			handle(info({ _transcription_v2: { id: 'b1', originator: 'bot', text: 'Hi, I', final: false } }));

			expect(update).toHaveBeenCalledWith({ id: 'b1', originator: 'bot', text: 'Hi, I', final: false }, 'session-1');
			expect(line).not.toHaveBeenCalled();
			expect(raw).not.toHaveBeenCalled();
		});

		it('treats anything but final: true as an interim', () => {
			const update = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION_UPDATE, update);

			handle(info({ _transcription_v2: { id: 'b1', originator: 'user', text: 'Hello' } }));

			expect(update).toHaveBeenCalledWith({ id: 'b1', originator: 'user', text: 'Hello', final: false }, 'session-1');
		});

		it.each([
			['no id', { originator: 'bot', text: 'x', final: true }],
			['an unknown originator', { id: 'b1', originator: 'agent', text: 'x', final: true }],
			['no text', { id: 'b1', originator: 'bot', final: true }],
			['a non-object payload', 'x'],
		])('drops a malformed snapshot (%s) without emitting anything', (_name, payload) => {
			const update = vi.fn();
			const raw = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION_UPDATE, update);
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.INFO_RECEIVED, raw);

			handle(info({ _transcription_v2: payload }));

			expect(update).not.toHaveBeenCalled();
			expect(raw).not.toHaveBeenCalled();
		});

		it('still emits v1 transcription lines as before', () => {
			const line = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION, line);

			handle(info({ _transcription: { originator: 'bot', messages: [{ text: 'Hi' }] } }));

			expect(line).toHaveBeenCalledWith({ originator: 'bot', messages: [{ text: 'Hi' }] }, 'session-1');
		});
	});

	describe('current session', () => {
		let ringing: MockRTCSession;
		let manager: SessionManager;

		beforeEach(() => {
			manager = new SessionManager();
			ringing = new MockRTCSession();
			manager.createSession(ringing as any);
			ringing.simulateProgress();
		});

		afterEach(() => {
			manager.destroy();
		});

		it('terminate works while ringing (before accepted)', () => {
			manager.terminate();

			expect(ringing.terminate).toHaveBeenCalledWith({
				status_code: 480,
				reason_phrase: 'Ended by user',
			});
		});

		it('tracks local and remote hold', () => {
			const updates: any[] = [];
			manager.on(COGNIGY_WEBRTC_EVENTS.SESSION_UPDATED, (s) => updates.push(s));

			ringing.emit('hold', { originator: 'local' });
			ringing.emit('hold', { originator: 'remote' });
			expect(updates.at(-1)).toMatchObject({ localHold: true, remoteHold: true });

			ringing.emit('unhold', { originator: 'local' });
			ringing.emit('unhold', { originator: 'remote' });
			ringing.emit('unhold', { originator: 'system' });
			expect(updates.at(-1)).toMatchObject({ localHold: false, remoteHold: false });
		});

		it('terminateAll terminates live sessions and keeps listeners', () => {
			const ended = new MockRTCSession();
			manager.createSession(ended as any);
			ended.simulateEnded();
			const listener = vi.fn();
			manager.on(COGNIGY_WEBRTC_EVENTS.RINGING, listener);

			manager.terminateAll();

			expect(ringing.terminate).toHaveBeenCalled();
			expect(ended.terminate).not.toHaveBeenCalled();
			expect(manager.getRawSession()).toBeNull();
			const next = new MockRTCSession();
			manager.createSession(next as any);
			next.simulateProgress();
			expect(listener).toHaveBeenCalledTimes(1);
		});

		it('terminate throws when no session is live', () => {
			ringing.simulateFailed();

			expect(() => manager.terminate()).toThrow('No active session to terminate');
		});

		it('mute before answer throws Session not established', () => {
			rtcSession.isEstablished.mockReturnValue(false);

			expect(() => sessionManager.mute()).toThrow('Session not established');
			expect(rtcSession.mute).not.toHaveBeenCalled();
		});

		it('prefers the active session over a newer ringing one', () => {
			// beforeEach's outer session is active; a newer session is ringing
			const other = new MockRTCSession();
			sessionManager.createSession(other as any);

			sessionManager.terminate();

			expect(rtcSession.terminate).toHaveBeenCalled();
			expect(other.terminate).not.toHaveBeenCalled();
		});

		it('falls back to the most recent live session and skips ended ones', () => {
			const older = new MockRTCSession();
			const newer = new MockRTCSession();
			manager.createSession(older as any);
			manager.createSession(newer as any);
			newer.simulateEnded();

			manager.terminate();

			expect(older.terminate).toHaveBeenCalled();
			expect(newer.terminate).not.toHaveBeenCalled();
			expect(ringing.terminate).not.toHaveBeenCalled();
		});
	});

	describe('getRawSession', () => {
		it('returns the current session and null after it ends', () => {
			expect(sessionManager.getRawSession()).toBe(rtcSession);

			rtcSession.simulateEnded();

			expect(sessionManager.getRawSession()).toBeNull();
		});

		it('returns null when there is no session', () => {
			const emptyManager = new SessionManager();

			expect(emptyManager.getRawSession()).toBeNull();

			emptyManager.destroy();
		});
	});

	describe('newInfo', () => {
		it('emits transcription without Object.hasOwn (pre-ES2022 browsers)', () => {
			const hasOwn = Object.hasOwn;
			const transcription = vi.fn();
			const infoReceived = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.TRANSCRIPTION, transcription);
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.INFO_RECEIVED, infoReceived);
			delete (Object as any).hasOwn;
			try {
				rtcSession.emit('newInfo', {
					originator: 'remote',
					info: { body: JSON.stringify({ _transcription: { messages: [] } }) },
				});
			} finally {
				Object.hasOwn = hasOwn;
			}

			expect(transcription).toHaveBeenCalledWith({ messages: [] }, rtcSession.data.sessionId);
			expect(infoReceived).not.toHaveBeenCalled();
		});
	});

	describe('createSession', () => {
		it('does not create or announce the same rtc session twice', () => {
			const createdSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.SESSION_CREATED, createdSpy);
			const other = new MockRTCSession();

			const first = sessionManager.createSession(other as any);
			const second = sessionManager.createSession(other as any);

			expect(second).toBe(first);
			expect(createdSpy).toHaveBeenCalledTimes(1);
			expect(sessionManager.getAllSessions()).toHaveLength(2);
		});
	});

	describe('early ICE', () => {
		it('does not call ready() for host candidates', () => {
			const evt = rtcSession.simulateIceCandidate('host');

			expect(evt.ready).not.toHaveBeenCalled();
		});

		it('calls ready() on the first srflx candidate', () => {
			const host = rtcSession.simulateIceCandidate('host');
			const srflx = rtcSession.simulateIceCandidate('srflx');
			const later = rtcSession.simulateIceCandidate('srflx');

			expect(host.ready).not.toHaveBeenCalled();
			expect(srflx.ready).toHaveBeenCalledTimes(1);
			expect(later.ready).not.toHaveBeenCalled();
		});

		it('calls ready() on the first relay candidate', () => {
			const evt = rtcSession.simulateIceCandidate('relay');

			expect(evt.ready).toHaveBeenCalledTimes(1);
		});

		it('counts candidates per session', () => {
			const other = new MockRTCSession();
			sessionManager.createSession(other as any);

			rtcSession.simulateIceCandidate('srflx');
			const evt = other.simulateIceCandidate('host');

			expect(evt.ready).not.toHaveBeenCalled();
		});

		it('ignores malformed candidates without throwing', () => {
			const ready = vi.fn();

			expect(() => rtcSession.emit('icecandidate', { candidate: null, ready })).not.toThrow();
			expect(() => rtcSession.emit('icecandidate', { candidate: {}, ready })).not.toThrow();
			expect(() =>
				rtcSession.emit('icecandidate', { candidate: { candidate: 'short' }, ready }),
			).not.toThrow();
			expect(ready).not.toHaveBeenCalled();
		});
	});

	// Transfers have no UI; accepting Replaces would open the microphone unprompted.
	describe('REFER and replaces', () => {
		it.each([
			['REFER', (rtc: MockRTCSession) => rtc.simulateRefer()],
			['replaces', (rtc: MockRTCSession) => rtc.simulateReplaces()],
		])('rejects an inbound %s', (_name, fire) => {
			const manager = new SessionManager();
			const onCreated = vi.fn();
			manager.on('sessionCreated', onCreated);
			const rtc = new MockRTCSession();
			manager.createSession(rtc as any);
			onCreated.mockClear();

			const data = fire(rtc);

			expect(data.reject).toHaveBeenCalledTimes(1);
			expect(data.accept).not.toHaveBeenCalled();
			expect(onCreated).not.toHaveBeenCalled();
			manager.destroy();
		});
	});

	describe('streamsChanged', () => {
		const audioTrack = (id: string) => ({ id, kind: 'audio' });
		const videoTrack = (id: string) => ({ id, kind: 'video' });

		class FakeStream {
			constructor(public tracks: any[] = []) {}
			addTrack = vi.fn();
		}

		const OriginalMediaStream = globalThis.MediaStream;

		beforeEach(() => {
			(globalThis as any).MediaStream = FakeStream;
		});

		afterEach(() => {
			(globalThis as any).MediaStream = OriginalMediaStream;
		});

		it('emits remote and local audio streams on accepted', () => {
			const spy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.STREAMS_CHANGED, spy);
			rtcSession.simulatePeerConnection();
			const pc = rtcSession._connection;
			pc.getReceivers.mockReturnValue([{ track: audioTrack('r1') }, { track: videoTrack('rv') }]);
			pc.getSenders.mockReturnValue([{ track: audioTrack('l1') }, { track: null }]);

			rtcSession.simulateAccepted();

			expect(spy).toHaveBeenCalledTimes(1);
			const [remote, local] = spy.mock.calls[0];
			expect(remote.tracks).toEqual([audioTrack('r1')]);
			expect(local.tracks).toEqual([audioTrack('l1')]);
		});

		it('emits null for a side without audio tracks', () => {
			const spy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.STREAMS_CHANGED, spy);
			rtcSession.simulatePeerConnection();
			rtcSession._connection.getSenders.mockReturnValue([{ track: audioTrack('l1') }]);

			rtcSession.simulateAccepted();

			const [remote, local] = spy.mock.calls[0];
			expect(remote).toBeNull();
			expect(local.tracks).toEqual([audioTrack('l1')]);
		});

		it('does not emit when neither side has audio tracks', () => {
			const spy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.STREAMS_CHANGED, spy);
			rtcSession.simulatePeerConnection();

			rtcSession.simulateAccepted();
			rtcSession._connection.dispatch('negotiationneeded');

			expect(spy).not.toHaveBeenCalled();
		});

		it('emits a null pair once when the last audio track goes away', () => {
			const spy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.STREAMS_CHANGED, spy);
			rtcSession.simulatePeerConnection();
			const pc = rtcSession._connection;
			pc.getReceivers.mockReturnValue([{ track: audioTrack('r1') }]);
			pc.dispatch('negotiationneeded');

			pc.getReceivers.mockReturnValue([]);
			pc.dispatch('negotiationneeded');
			pc.dispatch('negotiationneeded');

			expect(spy).toHaveBeenCalledTimes(2);
			expect(spy.mock.calls[1].slice(0, 2)).toEqual([null, null]);
		});

		it('tags streamsChanged with the originating session id', () => {
			const spy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.STREAMS_CHANGED, spy);
			rtcSession.simulatePeerConnection();
			rtcSession._connection.getReceivers.mockReturnValue([{ track: audioTrack('r1') }]);

			rtcSession.simulateAccepted();

			expect(spy.mock.calls[0][2]).toBe(rtcSession.data.sessionId);
		});

		it('emits on peer-connection track and negotiationneeded', () => {
			const spy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.STREAMS_CHANGED, spy);
			rtcSession.simulatePeerConnection();
			const pc = rtcSession._connection;
			pc.getReceivers.mockReturnValue([{ track: audioTrack('r1') }]);

			pc.dispatch('track', { track: audioTrack('r1') });
			pc.dispatch('negotiationneeded');

			expect(spy).toHaveBeenCalledTimes(2);
		});

		it('still forwards remote audio to the audio manager on track', () => {
			const audioManager = { handleRemoteStream: vi.fn() };
			sessionManager.setAudioManager(audioManager);
			rtcSession.simulatePeerConnection();

			rtcSession._connection.dispatch('track', { track: audioTrack('r1') });

			expect(audioManager.handleRemoteStream).toHaveBeenCalledTimes(1);
		});
	});
	describe('endInfo', () => {
		const remoteMessage = (headers: Record<string, string>, extra: Record<string, unknown> = {}) => ({
			...extra,
			hasHeader: (name: string) => name in headers,
			getHeader: (name: string) => headers[name],
		});

		it('exposes the Reason header text of a remote BYE as reason', () => {
			const endedSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.ENDED, endedSpy);

			rtcSession.emit('ended', {
				originator: 'remote',
				cause: 'Terminated',
				message: remoteMessage({ Reason: 'SIP ;cause=500 ;text="Speech-to-text failed: unauthorized"' }),
			});

			expect(endedSpy).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ originator: 'remote', description: '500', reason: 'Speech-to-text failed: unauthorized' }),
			);
		});

		it('sets reason to null when the remote BYE has no Reason header', () => {
			const endedSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.ENDED, endedSpy);

			rtcSession.emit('ended', { originator: 'remote', cause: 'Terminated', message: remoteMessage({}) });

			expect(endedSpy.mock.calls[0][1]).toMatchObject({ description: null, reason: null });
		});

		it('sets reason to null when the Reason header has no text', () => {
			const endedSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.ENDED, endedSpy);

			rtcSession.emit('ended', { originator: 'remote', cause: 'Terminated', message: remoteMessage({ Reason: 'SIP ;cause=200' }) });

			expect(endedSpy.mock.calls[0][1]).toMatchObject({ description: '200', reason: null });
		});

		it('keeps the status code as description and exposes the Reason text on a failed response', () => {
			const failedSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.FAILED, failedSpy);

			rtcSession.emit('failed', {
				originator: 'remote',
				cause: 'Rejected',
				message: remoteMessage({ Reason: 'SIP ;cause=500 ;text="Text-to-speech failed: quota exceeded"' }, { status_code: 480 }),
			});

			expect(failedSpy.mock.calls[0][1]).toMatchObject({ description: '480', reason: 'Text-to-speech failed: quota exceeded' });
		});

		it('decodes quoted-pair escapes in the Reason text', () => {
			const endedSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.ENDED, endedSpy);

			rtcSession.emit('ended', {
				originator: 'remote',
				cause: 'Terminated',
				message: remoteMessage({ Reason: 'SIP ;cause=500 ;text="Speech-to-text failed: \\"unauthorized\\" \\\\ retry"' }),
			});

			expect(endedSpy.mock.calls[0][1]).toMatchObject({ description: '500', reason: 'Speech-to-text failed: "unauthorized" \\ retry' });
		});

		it('ignores a Reason header that cannot be parsed', () => {
			const endedSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.ENDED, endedSpy);

			rtcSession.emit('ended', { originator: 'remote', cause: 'Terminated', message: remoteMessage({ Reason: 'garbage;;' }) });

			expect(endedSpy.mock.calls[0][1]).toMatchObject({ description: null, reason: null });
		});

		it('ignores the Reason header of a local hang-up', () => {
			const endedSpy = vi.fn();
			sessionManager.on(COGNIGY_WEBRTC_EVENTS.ENDED, endedSpy);

			rtcSession.emit('ended', {
				originator: 'local',
				cause: 'Terminated',
				message: remoteMessage({ Reason: 'SIP ;cause=200 ;text="Ended by user"' }),
			});

			expect(endedSpy.mock.calls[0][1]).toMatchObject({ originator: 'local', reason: null });
		});
	});
});
