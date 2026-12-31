# mac_packer

`mac_packer` will orchestrate macOS packaging for HagiCode: resolve Desktop, Server, and Turbo Engine DLC releases, stage the runtime payload, build DMG and ZIP packages for `osx-arm64` and `osx-x64`, and publish GitHub release metadata. It follows [`win_store_packer`](https://github.com/HagiCode-org/win_store_packer).

The packaging pipeline is not implemented yet. No Apple certificates or keys are configured.
