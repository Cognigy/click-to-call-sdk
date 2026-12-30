## [0.7.1](https://github.com/Cognigy/click-to-call-sdk/compare/v0.7.0...v0.7.1) (2026-12-30)


### Bug Fixes

* **ci:** CGY-55212 publish to npm only from main ([#24](https://github.com/Cognigy/click-to-call-sdk/issues/24)) ([c4a9005](https://github.com/Cognigy/click-to-call-sdk/commit/c4a900500bafdfd1c7aaf56c1fff279037acadee))

# [0.7.0](https://github.com/Cognigy/click-to-call-sdk/compare/v0.6.0...v0.7.0) (2026-12-22)


### Features

* **sdk:** expose the remote Reason header text as endInfo.reason CGY-47608 ([#23](https://github.com/Cognigy/click-to-call-sdk/issues/23)) ([81fc648](https://github.com/Cognigy/click-to-call-sdk/commit/81fc6487fb1ee0435ecaae60a363a34e750a720b))

# [0.6.0](https://github.com/Cognigy/click-to-call-sdk/compare/v0.5.0...v0.6.0) (2026-12-16)


### Features

* **sdk:** fresh FedRAMP call ticket on every INVITE, stacked on [#12](https://github.com/Cognigy/click-to-call-sdk/issues/12) CGY-52683 ([#22](https://github.com/Cognigy/click-to-call-sdk/issues/22)) ([6c2978e](https://github.com/Cognigy/click-to-call-sdk/commit/6c2978eb59e76d3b1200b67a5953c1a4fd5f1321)), closes [click-to-call-widget#8](https://github.com/click-to-call-widget/issues/8) [click-to-call-widget#9](https://github.com/click-to-call-widget/issues/9) [#fragment](https://github.com/Cognigy/click-to-call-sdk/issues/fragment)

# [0.5.0](https://github.com/Cognigy/click-to-call-sdk/compare/v0.4.0...v0.5.0) (2026-12-08)


### Features

* **client:** call state, lifecycle and config API for the click-to-call widget (CGY-41210) ([#12](https://github.com/Cognigy/click-to-call-sdk/issues/12)) ([43c4f26](https://github.com/Cognigy/click-to-call-sdk/commit/43c4f2674d66b82dca1bb9be97ccb2eafbade9df)), closes [click-to-call-widget#8](https://github.com/click-to-call-widget/issues/8) [click-to-call-widget#9](https://github.com/click-to-call-widget/issues/9)

# [0.4.0](https://github.com/Cognigy/click-to-call-sdk/compare/v0.3.0...v0.4.0) (2026-12-02)


### Features

* **sip:** send X-VG-CALL-CLIENT header on INVITE (CGY-52199) ([#20](https://github.com/Cognigy/click-to-call-sdk/issues/20)) ([5ec47d3](https://github.com/Cognigy/click-to-call-sdk/commit/5ec47d39bbc1ed6d4b4e34ef4139a5e5ba900e6b))

# [0.3.0](https://github.com/Cognigy/click-to-call-sdk/compare/v0.2.3...v0.3.0) (2026-12-02)


### Features

* **sdk:** realtimeTranscription option and transcriptionUpdate event (CGY-51557) ([#19](https://github.com/Cognigy/click-to-call-sdk/issues/19)) ([04724c2](https://github.com/Cognigy/click-to-call-sdk/commit/04724c28602947b6947b472e01a691cd71c6adea))

## [0.2.3](https://github.com/Cognigy/click-to-call-sdk/compare/v0.2.2...v0.2.3) (2026-11-09)


### Bug Fixes

* **sip:** stop logging SIP and TURN credentials (CGY-47927) ([#18](https://github.com/Cognigy/click-to-call-sdk/issues/18)) ([e33d76a](https://github.com/Cognigy/click-to-call-sdk/commit/e33d76a735e69b87279e92eca01a9b6700ee5e5a))

## [0.2.2](https://github.com/Cognigy/click-to-call-sdk/compare/v0.2.1...v0.2.2) (2026-10-06)


### Bug Fixes

* **sip:** never REGISTER, authenticate legacy endpoints on the INVITE (CGY-41743) ([#16](https://github.com/Cognigy/click-to-call-sdk/issues/16)) ([c83fbb8](https://github.com/Cognigy/click-to-call-sdk/commit/c83fbb832f130d84d07180d8e30d160a6ea818d5))

## [0.2.1](https://github.com/Cognigy/click-to-call-sdk/compare/v0.2.0...v0.2.1) (2026-10-05)


### Bug Fixes

* **sip:** keep legacy endpoints on REGISTER and app-<applicationSid> (CGY-42103) ([#15](https://github.com/Cognigy/click-to-call-sdk/issues/15)) ([d8916ce](https://github.com/Cognigy/click-to-call-sdk/commit/d8916ce8f606100735c10070abb8ddb893ac2b10))

# [0.2.0](https://github.com/Cognigy/click-to-call-sdk/compare/v0.1.1...v0.2.0) (2026-09-28)


### Features

* **session:** send DTMF tones during a call (CGY-40577) ([#11](https://github.com/Cognigy/click-to-call-sdk/issues/11)) ([083641c](https://github.com/Cognigy/click-to-call-sdk/commit/083641c6bbc1127ba5dd2535decda6a79e8d6598))

## [0.1.1](https://github.com/Cognigy/click-to-call-sdk/compare/v0.1.0...v0.1.1) (2026-09-25)


### Bug Fixes

* **release:** publish to npm from the release job ([#8](https://github.com/Cognigy/click-to-call-sdk/issues/8)) ([65917d0](https://github.com/Cognigy/click-to-call-sdk/commit/65917d0df94e8abe4c1c5c6854cea48b76538541))
* **release:** publish to npm via trusted publishing ([#10](https://github.com/Cognigy/click-to-call-sdk/issues/10)) ([5fdbc5a](https://github.com/Cognigy/click-to-call-sdk/commit/5fdbc5a4d044f69ca92845a4c5721100a37962ad))

# [0.1.0](https://github.com/Cognigy/click-to-call-sdk/compare/v0.0.6...v0.1.0) (2026-09-25)


### Bug Fixes

* **sip:** skip REGISTER for runtime endpoints and use the wsUri host (CGY-39140) ([#6](https://github.com/Cognigy/click-to-call-sdk/issues/6)) ([ffb1b1c](https://github.com/Cognigy/click-to-call-sdk/commit/ffb1b1c50f8ac690840aa028e288ee9b1083ebd2))


### Features

* let click-to-call SDK declare org/project/endpoint identity (CGY-38734) ([#5](https://github.com/Cognigy/click-to-call-sdk/issues/5)) ([eff2e9d](https://github.com/Cognigy/click-to-call-sdk/commit/eff2e9dbf30700ab2423bd93a0d0df857b6e0d83)), closes [#4](https://github.com/Cognigy/click-to-call-sdk/issues/4)
