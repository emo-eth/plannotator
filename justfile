# Seeded simulation of the Inbox server (sim/README.md). just sim; just sim --seed 24; just sim --replay <trace>
sim *args:
    @bun sim/runner.ts {{args}}

# Tests of the simulator itself.
test-sim:
    bun test ./sim
