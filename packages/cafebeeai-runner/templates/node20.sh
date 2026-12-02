# Removed with the template system (rule 40 rewrite): there are no per-template prescripts any more.
# An environment is created as an empty directory and whatever the project needs is installed by the model
# through runner_exec. Host-level toolchain selection belongs to `before_script` in runner.config.yaml,
# which runs before EVERY command (cheap and idempotent only - never `npm install`).
# This file is a tombstone so nobody copies the retired contract.
