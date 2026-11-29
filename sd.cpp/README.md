# stable-diffusion.cpp for hearth

hearth draws pictures through [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp)'s `sd-server`
(README, "Drawing pictures"). [`win/`](win/README.md) and [`linux/`](linux/README.md) set it up and run it.

## Versions tested

| | sd.cpp release | Released | Build | Where |
|---|---|---|---|---|
| Windows | `master-1154-3d0df00` | 2026-11-28 | the release's CUDA 12 build | an RTX 4060 laptop (8 GB): `sd-cli`, and `sd-server` for hearth's drawing |
| Linux | `master-1039-290148d` | 2026-11-01 | the release's Vulkan build | the mini PC's Radeon 780M: `sd-cli` |

The same prompt and seed with the same Kroma files (`kroma-v0.3.1-turbo-opd-Q6_K`, Qwen3-VL-4B Q8_0, the Wan 2.1
VAE) drew nearly identical pictures on the two, 115 commits and CUDA against Vulkan apart. A seed fixes the starting
noise, which sd.cpp makes the same way on every backend; the arithmetic after it can differ a little between
versions and backends, so nearly identical, not byte for byte.

The Linux setup was also tested building `master-1154-3d0df00` from source, for Vulkan and the CPU, on Ubuntu 24.04
(the mini PC): the setup and the server, without drawing a picture there.

## Going back to one of these

The setups take the latest release unless told otherwise, so if pictures start to differ:

```
.\setup-sd-cpp.ps1 -Release master-1154-3d0df00        # Windows
./setup-sd-cpp.sh --release master-1154-3d0df00          # Linux (built from source on Ubuntu 24.04)
./setup-sd-cpp.sh --release master-1039-290148d          # Linux (its Ubuntu 24.04 build runs as is)
```

`master-1039-290148d`'s `sd-server` already has the job API and `--model-dir` that hearth uses, but not
`--api-key-file` or `--weight-residency-ttl`. To serve hearth from it, take both out of `serve.sh` / `serve.cmd`:
the server then answers anyone who can reach its port, and keeps a model loaded until it stops.
