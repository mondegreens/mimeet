// Command handling: every cmd is acked within 200 ms; long work reports a later event.
import AVFoundation
import CoreGraphics
import CopilotKit
import Foundation

extension Capture {
    func handle(_ c: Connection, _ m: [String: Any]) {
        let type = m["type"] as? String ?? ""
        if type == "hb" || type == "ack" { if type == "ack" { selfTestAck(m) }; return }
        if type == "cmd", m["cmd"] != nil { voiceControl(c, m); return }
        guard type == "cmd", let id = m["id"] as? String ?? (m["id"] as? Int).map(String.init), let name = m["name"] as? String else {
            Log.shared.event("ipc_unknown", ["type": type]); return
        }
        let args = m["args"] as? [String: Any] ?? [:]
        let durableControl = name == "set_capture"
        let commandKey = "\(session?.callID ?? ""):\(c.peerPID):\(id)"
        if durableControl, let result = controlResults[commandKey] { c.send("ack", result, src: "capture"); return }
        if durableControl, controlWaiters[commandKey] != nil { controlWaiters[commandKey]?.append(c); return }
        if durableControl { controlWaiters[commandKey] = [c] }
        func ack(_ ok: Bool, _ err: String? = nil, _ extra: [String: Any] = [:]) {
            var f = extra; f["id"] = id; f["ok"] = ok; f["err"] = err ?? NSNull()
            if durableControl {
                controlResults[commandKey] = f
                for peer in controlWaiters.removeValue(forKey: commandKey) ?? [c] { peer.send("ack", f, src: "capture") }
                if controlResults.count > 256, let first = controlResults.keys.first { controlResults.removeValue(forKey: first) }
            } else { c.send("ack", f, src: "capture") }
        }
        let testOnly: Set<String> = ["test_zero_tap", "test_probe_fail", "test_drop_io", "test_capture", "test_reference", "test_fake_app", "test_fault", "test_app_devices", "test_reference_die", "test_log", "test_headset", "test_process"]
        if testOnly.contains(name) && !isTestMode { ack(false, "test_mode_off"); return }
        switch name {
        case "replay":
            let e = (args["epoch"] as? UInt64) ?? UInt64((args["epoch"] as? Int) ?? 0)
            let since = (args["since_eseq"] as? UInt64) ?? UInt64((args["since_eseq"] as? Int) ?? 0)
            let r = events.replay(to: c, epoch: e, since: since, src: "capture")
            r.ok ? ack(true, nil, ["count": r.count]) : ack(false, "replay_gap")
        case "status":
            ack(true, nil, status())
        case "set_capture":
            guard let on = args["enabled"] as? Bool else { ack(false, "bad_args"); return }
            if args.keys.contains("expected_call_id") {
                guard let expectedID = args["expected_call_id"] as? String, !expectedID.isEmpty else { ack(false, "bad_args"); return }
                guard let active = call.current, active.started, active.callID == expectedID else { ack(false, "stale_call_id"); return }
            }
            setEnabled(on, by: args["by"] as? String ?? c.role ?? "?", callID: args["call_id"] as? String, once: args["once"] as? Bool ?? false)
            ack(true, nil, ["state": stateName])
        case "start_call":                                   // Start now with no call running: a call by hand, recorded at once
            // test stands only: the sound a call by hand records (its default is a steady tone the quiet rule counts as speech)
            if isTestMode { var files: [String: String] = [:]; if let f = args["remote_file"] as? String { files["remote"] = f }; if let f = args["mic_file"] as? String { files["mic"] = f }; call.manualFiles = files }
            let r = call.startManual(by: args["by"] as? String ?? c.role ?? "?")
            Log.shared.event("manual_call", ["call_id": r.id, "started": r.started])
            ack(true, nil, ["call_id": r.id, "started": r.started, "state": stateName])
        case "end_call":                                     // End only the copilot session; never hangs up the external call
            if args.keys.contains("expected_call_id") {
                guard let expectedID = args["expected_call_id"] as? String, !expectedID.isEmpty else { ack(false, "bad_args"); return }
                guard let active = call.current, active.started, active.callID == expectedID else { ack(false, "stale_call_id"); return }
            }
            let was = call.current
            call.endByUser() ? ack(true, nil, ["call_id": was?.callID ?? "", "app_bundle_id": was?.app ?? ""])
                             : ack(false, "no_active_call")
        case "rebuild":
            ack(session != nil); rebuild(cause: "command")
        case "refresh_own":
            // Voice translation: the engine started a voice player after this
            // tap was made. A global tap excludes only processes that existed when it was built, so it is rebuilt to leave the new
            // player out; a per-process tap never hears the players and stays as it is.
            guard session != nil else { ack(false, "no_session"); return }
            if let t = remote as? TapSource, case .global = t.mode { ack(true, nil, ["rebuilt": true]); rebuild(cause: "voice_player") }
            else { ack(true, nil, ["rebuilt": false]) }
        case "listen_replay" where voice?.ownsOriginal == true, "duck" where voice?.ownsOriginal == true:
            ack(false, "exclusive_voice_selector_owns_output")
        case "listen_replay":
            // Listen as: the call app's sound muted at the tap and played by capture, so it can be lowered under the translation
            guard let on = args["on"] as? Bool else { ack(false, "bad_args"); return }
            guard session != nil else { ack(false, "no_session"); return }
            guard let t = remote as? TapSource else { ack(false, "no_tap"); return }
            guard t.perApp else { Log.shared.event("listen_replay", ["on": on, "skipped": "global_tap"]); ack(false, "global_tap"); return }
            let st = t.setListenReplay(on)
            Log.shared.event("listen_replay", ["on": on, "osstatus": Int(st)])
            st == noErr ? ack(true, nil, ["replay": on]) : ack(false, "tap_property", ["osstatus": Int(st)])
        case "duck":
            // the original lower for `ms` while a translation piece plays; renewed by the engine, ends by itself
            let ms = min(30_000, max(0, (args["ms"] as? Int) ?? 0)), level = Float(min(1, max(0.05, (args["level"] as? Double) ?? 0.3)))
            guard flags.replaying else { ack(false, "not_replaying"); return }
            flags.duck(ms: ms, level: level)
            ack(true, nil, ["ms": ms, "level": Double(level)])
        case "self_test":
            if session != nil { ack(false, "session_active"); return }
            guard let bar = server.snapshot().first(where: { $0.role == "bar" && $0.helloReceived }) else { ack(false, "bar_not_connected"); return }
            ack(true); runSelfTest(id: id, bar: bar)
        case "request_permissions":
            // setup asks only for the microphone and system audio: this build never asks for screen recording
            ack(true); requestPermissions(id: id)
        case "permissions_status":
            let mic: String
            switch AVCaptureDevice.authorizationStatus(for: .audio) {
            case .authorized: mic = "authorized"; case .denied: mic = "denied"; case .restricted: mic = "restricted"
            case .notDetermined: mic = "not_determined"; @unknown default: mic = "unknown" }
            ack(true, nil, ["mic": mic])
        case "speech_activity":
            // `age_ms`: how long ago the engine last heard speech, by its own clock. The engine's clock (Node's hrtime) counts the
            // time the Mac slept and this one (mach_absolute_time) does not, so an absolute reading from it is hours ahead on any Mac
            // that has slept since it started: clamped to "now", it would say "they are talking" every second and a call would never end by
            // their quiet (the two clocks can be hours apart after a sleep). `last_speech_ns` is kept for an engine that sends no age.
            if let ch = args["channel"] as? String {
                let now = HostClock.ns(), key: Channel = ch == "remote" ? .remote : .mic
                if let age = (args["age_ms"] as? Double) ?? (args["age_ms"] as? Int).map(Double.init), age >= 0 {
                    let ageNs = UInt64(min(age, 86_400_000) * 1_000_000)
                    engineSpeech[key] = now > ageNs ? now - ageNs : 0; engineSpeechAt = now
                } else if let t = args["last_speech_ns"] as? Int, t > 0 {
                    // never later than this process's clock, never negative: the engine's clock reading can lead ours by a hair
                    engineSpeech[key] = min(UInt64(t), now); engineSpeechAt = now
                }
            }
            ack(true)
        case "power":
            let ev = args["event"] as? String ?? ""
            if ev == "will_sleep" { for p in pipes.values { p.pendingGapCause = "sleep" } }
            if ev == "did_wake" { rebuild(cause: "sleep") }
            ack(true)
        // COPILOT_TEST only (including the synthetic sources).
        case "test_zero_tap":
            flags.zero(ms: args["ms"] as? Int ?? 1000); ack(true)
        case "test_probe_fail":
            // the probe runs on real sources only; a stand's file or tone source starts it here, so the failure path is the product's
            probeForceFail = args["on"] as? Bool ?? true
            if probeTimer == nil && session != nil { startProbe() }
            ack(true)
        case "test_drop_io":
            // `channel`: only that side's I/O; `until_rebuild`: dead until a rebuild restarts the source (the headphone case:
            // the other side's buffers stop for good while the mic goes on), else back by itself after `ms`
            let ms = args["ms"] as? Int ?? 500
            let only: Channel? = (args["channel"] as? String).flatMap { $0 == "remote" ? .remote : $0 == "mic" ? .mic : nil }
            let untilRebuild = args["until_rebuild"] as? Bool ?? false
            wlock.lock()
            for (ch, p) in pipes where only == nil || ch == only { if untilRebuild { p.dropUntilRebuild = true } else { p.dropUntilNs = HostClock.ns() + UInt64(ms) * 1_000_000 } }
            wlock.unlock()
            ack(true, nil, ["t_ns": HostClock.ns()])
        case "test_reference":
            referenceOverrideDb = args["db"] as? Double ?? (args["db"] as? Int).map(Double.init); ack(true)
        case "test_capture":
            let on = args["on"] as? Bool ?? true
            if on {
                guard session == nil else { ack(false, "session_active"); return }
                let src = Source(rawValue: args["source"] as? String ?? "synthetic") ?? .synthetic
                var files: [String: String] = [:]
                if let f = args["remote_file"] as? String { files["remote"] = f }
                if let f = args["mic_file"] as? String { files["mic"] = f }
                let mult = (args["rate_mult"] as? Double) ?? (args["rate_mult"] as? Int).map(Double.init) ?? 200
                func dbl(_ k: String) -> Double { (args[k] as? Double) ?? (args[k] as? Int).map(Double.init) ?? 0 }
                var shape = SyntheticSource.Shape()
                if dbl("device_rate") > 0 { shape.rate = dbl("device_rate") }
                if dbl("chunk_frames") > 0 { shape.frames = Int(dbl("chunk_frames")) }
                shape.burstEveryS = dbl("burst_every_s"); shape.clockPpm = dbl("clock_ppm")
                openSession(.init(kind: .test, source: src, app: args["app"] as? String, callID: nil, files: files, rateMult: mult,
                                  patternBoth: args["both"] as? Bool ?? false, silenceEveryS: dbl("silence_every_s"), silenceS: dbl("silence_s"), shape: shape))
                // Hard cap: a test session never outlives max_s (default 60 s), even if the test dies.
                let cap = args["max_s"] as? Int ?? 60
                testCapTimer?.cancel()
                let w = DispatchWorkItem { [self] in if session?.kind == .test { closeSession(reason: "test_capture_cap") } }
                testCapTimer = w; ctl.asyncAfter(deadline: .now() + .seconds(cap), execute: w)
                ack(true, nil, ["state": stateName, "write_index": rings[.remote]!.writeIndex])
            } else {
                if session?.kind == .test { closeSession(reason: "test_capture_off") }
                ack(true)
            }
        case "test_headset":                                 // COPILOT_TEST only: headphones in or out, as the device check reports it
            _ = events.emit("headset", ["present": args["present"] as? Bool ?? true]); ack(true)
        case "test_fault":                                   // COPILOT_TEST only: a capture fault event, as a failed tap or mic start emits it
            _ = events.emit("fault", ["dep": args["dep"] as? String ?? "capture_mic", "state": args["state"] as? String ?? "down", "reason": args["reason"] as? String ?? "test"]); ack(true)
        case "test_process":                                 // COPILOT_TEST only: an audio process listed with no notification (see injectedProcs)
            let bid = args["bundle_id"] as? String ?? ""
            call.injectedProcs.removeAll { $0.bundleID == bid }
            if args["remove"] as? Bool != true {
                let n = AudioObjectID(call.injectedProcs.count) + CallMachine.injectedObjBase
                call.injectedProcs.append(HAL.Proc(obj: n, pid: pid_t(args["pid"] as? Int ?? 99_999), bundleID: bid, input: args["input"] as? Bool ?? true, output: args["output"] as? Bool ?? true,
                                                   owner: args["owner"] as? String ?? CallApps.owner(pid: 0, bundleID: bid) ?? ""))
            }
            ack(true, nil, ["t_ns": HostClock.ns()])
        case "test_fake_app":
            // one app, or `apps: [...]` applied together (a tick never sees half of them)
            let list = (args["apps"] as? [[String: Any]]) ?? [args]
            for a in list {
                guard let b = a["bundle_id"] as? String else { ack(false, "bad_args"); return }
                if a["remove"] as? Bool == true { call.fake[b] = nil } else {
                    call.fake[b] = (a["input"] as? Bool ?? false, a["output"] as? Bool ?? false)
                    var files: [String: String] = [:]
                    if let f = a["remote_file"] as? String { files["remote"] = f }
                    if let f = a["mic_file"] as? String { files["mic"] = f }
                    if !files.isEmpty { call.fakeFiles[b] = files }
                    if a["voice_devices"] as? Bool == true { call.fakeVoiceDevices.insert(b) } else { call.fakeVoiceDevices.remove(b) }
                }
            }
            ack(true)
        case "test_log":                                     // COPILOT_TEST only: n log lines of about 200 bytes (log rotation check)
            let n = min(args["n"] as? Int ?? 100, 100_000)
            for i in 0..<n { Log.shared.event("test_log", ["i": i, "pad": String(repeating: "x", count: 120)]) }
            ack(true, nil, ["n": n])
        case "test_app_devices":                             // COPILOT_TEST only: the call app now uses these devices (test seam); clear = back to the real lookup
            if args["clear"] as? Bool == true { appDevicesOverride = nil } else { appDevicesOverride = (args["out"] as? String, args["mic"] as? String) }
            appDevicesChanged("test", after: 0.05); ack(true)
        case "test_reference_die":                           // COPILOT_TEST only: the reference stream dies and the check recreates it (test seam)
            referenceFactory = { SCKReference(stub: true) }
            if reference == nil { reference = SCKReference(stub: true) }
            reference?.markDead("test")
            checkReference()
            ack(true, nil, ["restarts": referenceRestarts, "dead_now": reference?.dead ?? true])
        default:
            ack(false, "unknown_command")
        }
    }

    /// A voice control from the attach child (role `voice_control`): decoded, then applied by the call's voice state. Outside a call
    /// only the status and Recording Off apply; anything else is refused as a stale call.
    func voiceControl(_ c: Connection, _ m: [String: Any]) {
        let id = m["id"] as? String ?? ""
        guard let command = try? VoiceWire.decode(VoiceControlCmd.self, fromObject: m) else {
            let fields = (try? VoiceWire.object(VoiceControlAck(id: id, ok: false, err: VoiceReason.decodeError.rawValue, stateRevision: idleVoiceRevision))) ?? [:]
            c.send("ack", fields, src: "capture"); return
        }
        if let voice { voice.control(c, command); return }
        // a talk key held through call end: its release closes the interval in the session that opened it, at once, instead of
        // the interval and its gate waiting for the hold timeout
        if command.cmd == .voicePtt, command.args.on == false, let expected = command.expectedCallId,
           let ended = finishedVoice.last(where: { $0.callId == expected }) { ended.control(c, command); return }
        func reply(_ ok: Bool, _ err: String?) {
            let fields = (try? VoiceWire.object(VoiceControlAck(id: command.id, ok: ok, err: err, stateRevision: idleVoiceRevision))) ?? [:]
            c.send("ack", fields, src: "capture")
        }
        switch command.cmd {
        case .voiceStatus:
            reply(true, nil)
            let snapshot = VoiceSession.idleSnapshot(captureInstance: captureInstance, recording: enabled ? .on : .off, revision: idleVoiceRevision)
            if let envelope = try? VoiceWire.object(VoiceControlEnvelope(payload: snapshot)) { c.send("voice_control", envelope, src: "capture") }
        case .recordingStop:
            reply(true, nil)
            setEnabled(false, by: "voice", callID: nil)
        default:
            reply(false, VoiceReason.staleCall.rawValue)
        }
    }

    /// First run: mic request, then a private 1 s tap with I/O (System Audio prompt).
    func requestPermissions(id: String) {
        AVCaptureDevice.requestAccess(for: .audio) { [self] micOK in
            ctl.async { [self] in
                let p = ChannelPipe(channel: .remote, ring: rings[.remote]!, mirror: nil, marks: marks)
                let t = TapSource(mode: .global(exclude: ownProcesses()), muted: false, pipe: p, flags: RTFlags(), outputUID: nil)
                let st = t.start()
                ctl.asyncAfter(deadline: .now() + 1) { [self] in
                    let probe = t.probe(); t.stop()
                    events.emit("permissions", ["id": id, "mic": micOK, "tap_start": Int(st), "tap_probe": Int(probe)])
                }
            }
        }
    }
}
