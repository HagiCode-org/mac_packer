# Mac Packer - Agent Configuration

Inherits all behavior from `/AGENTS.md` at the monorepo root.

## Project Context

`mac_packer` is the macOS counterpart of `win_store_packer`: release resolution, publish plan, trigger, draft release and metadata for `osx-arm64` and `osx-x64`. The pipeline is not implemented yet.

## Agent Guidelines

- Run commands from `repos/mac_packer/`.
- Never commit Apple certificates, keys or passwords. Without them the pipeline must build unsigned packages and succeed.
- Workflow form `local-hub-source-2way` (see `hagi:repo-workflow`): commit on `main`, run `git pull --rebase origin main` before pushing to `origin` (the NAS). Never force-push, and never push to the GitHub remote directly.
