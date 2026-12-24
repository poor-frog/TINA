# Apple Silicon transcription backend (VieGem MPS)

MLX Whisper has been retired. The `apple` (`GPU (MacBook)`) slot now controls **VieGem MPS**
(`5CD-AI/VieGem-ASR` + KenLM + FSMN-VAD) running natively on macOS Apple Silicon via
[`deploy/transcription/viegem`](../viegem/README.md) on port `18005`.

Docker Desktop / OrbStack Linux containers cannot access Apple's MPS/Metal device directly, so
`deploy/compose/bin/stack.py` automatically runs the native macOS LaunchAgent
(`local.tina.viegem`) with `TINA_VIEGEM_DEVICE=mps` and registers it under the `apple` slot
(`apple_url`), keeping `viegem` (`CPU (Default)`) reserved for CPU workers.

## Connect a remote Mac worker

If your main TINA stack runs on another host (for example a Linux/CPU machine), start the native
VieGem MPS worker on the Apple Silicon Mac, then in **Settings → Global defaults → Global
Transcription Backend** set:

- **GPU (MacBook) · VieGem MPS endpoint** (`apple_url`): `http://<mac-host>:18005`
- **GPU (MacBook) token** (`apple_token`): the Mac worker's `TINA_VIEGEM_TOKEN`

When no local MPS LaunchAgent or remote `apple_url` is provisioned, the **GPU (MacBook)** option
stays disabled (`Not available on this host`). On hosts without a CPU worker, **CPU (Default)**
likewise stays disabled.
