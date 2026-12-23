#!/bin/bash
# Unit tests for seed-skills and seed-scheduled-tasks seeding logic.
# Run: bash scripts/__tests__/seed-skills.test.sh

set -e

PASS=0
FAIL=0
TMPDIR_BASE=$(mktemp -d)
trap 'rm -rf "$TMPDIR_BASE"' EXIT

pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }

INSTALL_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

echo "seed-skills tests"
echo "================="

# SEEDALKONYV917: tests 1 and 2 used to carry their own copy of the seeding loop, with the bug of the original in it
# (top-level files only), and counted skills. So they stayed green while every install lost a skill's scripts/ and
# references/. They now run the loop cut out of each shipped script, and count files.
SEED_SKILLS_DIR="$INSTALL_DIR/seed-skills"

# The seed-skills loop of the script file $1, verbatim (from its `for` line to the `done` at the same indent). Nothing at all when
# another line at that indent or further out comes first: the code after the loop must never run from here.
skill_loop() {
  awk '
    !on && /^ *for skill_dir in "\$SEED_SKILLS_DIR"\/\*\/; do$/ { on = 1; ind = $0; sub(/for.*/, "", ind); buf = $0 "\n"; next }
    !on || !/[^ ]/ { next }
    { buf = buf $0 "\n" }
    $0 == ind "done" { printf "%s", buf; exit }
    match($0, /[^ ]/) - 1 <= length(ind) { exit }
  ' "$1"
}

# Run the loop of script $1 against the shipped seed-skills/, into $2, with the seed language $3.
run_skill_loop() {
  local probe="$TMPDIR_BASE/probe.sh"
  {
    echo 'set -u'
    printf 'HOME=%q\n' "$TMPDIR_BASE"
    printf 'INSTALL_DIR=%q; SEED_SKILLS_DIR=%q; SKILLS_DIR=%q; SEED_LANG=%q\n' "$INSTALL_DIR" "$SEED_SKILLS_DIR" "$2" "$3"
    echo 'RESEED_FLEET=0; SEED_NEW=0; SEED_SKIP=0; SEED_FORCED=0'
    echo '. "$INSTALL_DIR/scripts/lib/seed-lang.sh"'
    skill_loop "$INSTALL_DIR/$1"
    echo 'echo "$SEED_NEW $SEED_SKIP"'
  } > "$probe"
  bash "$probe"
}

count_lines() { grep -c . || true; }

# --- Test 0: the cut-out finds the loop, and is empty when it cannot ---
echo ""
echo "Test 0: the seeding loop is cut out of each script, and nothing is when its first or last line is not found"
SCRIPTS=""   # the scripts tests 1 and 2 run; one without a loop has failed here already
for script in install-linux.sh install-macos.sh update.sh; do
  if [ -z "$(skill_loop "$INSTALL_DIR/$script")" ]; then
    fail "$script: the seed-skills loop was not found (its 'for' line or its closing 'done' changed): update skill_loop"
    continue
  fi
  SCRIPTS="$SCRIPTS $script"
  pass "$script: loop found"

  sed 's/for skill_dir in /for other_dir in /' "$INSTALL_DIR/$script" > "$TMPDIR_BASE/no-start.sh"
  awk '
    /^ *for skill_dir in / { on = 1; ind = $0; sub(/for.*/, "", ind) }
    on && $0 == ind "done" { $0 = $0 " # end"; on = 0 }
    { print }
  ' "$INSTALL_DIR/$script" > "$TMPDIR_BASE/no-end.sh"
  for broken in no-start no-end; do
    if cmp -s "$INSTALL_DIR/$script" "$TMPDIR_BASE/$broken.sh"; then
      fail "$script ($broken): the broken copy equals the script, this case checks nothing"
    elif [ -z "$(skill_loop "$TMPDIR_BASE/$broken.sh")" ]; then
      pass "$script ($broken): nothing is cut out"
    else
      fail "$script ($broken): $(skill_loop "$TMPDIR_BASE/$broken.sh" | count_lines) lines cut out, expected none"
    fi
  done
done

# --- Test 1: every tracked file of every shipped skill is installed ---
echo ""
echo "Test 1: each script's own loop installs every file of every shipped skill"
WANT="$TMPDIR_BASE/want.txt"
git -C "$SEED_SKILLS_DIR" ls-files | LC_ALL=C sort > "$WANT"
WANT_N=$(count_lines < "$WANT")
WANT_SUB=$(grep '/.*/' "$WANT" | count_lines)

# Without a file in a subdir the comparison below could not see the bug at all.
if [ "$WANT_SUB" -ge 1 ]; then
  pass "the shipped skills hold $WANT_N files, $WANT_SUB of them in a subdir"
else
  fail "no shipped skill has a file in a subdir: this test cannot see a dropped subdir"
fi

for script in $SCRIPTS; do
  for lang in hu en; do
    out="$TMPDIR_BASE/t1-$script-$lang"
    mkdir -p "$out"
    run_skill_loop "$script" "$out" "$lang" > /dev/null
    (cd "$out" && find . -type f | sed 's|^\./||' | LC_ALL=C sort) > "$out.txt"
    if diff "$WANT" "$out.txt" > "$out.diff"; then
      pass "$script ($lang): $WANT_N of $WANT_N files installed"
    else
      fail "$script ($lang): $(count_lines < "$out.txt") of $WANT_N files installed; differs: $(grep '^[<>]' "$out.diff" | tr '\n' ' ')"
    fi
  done
done

# --- Test 2: an existing skill directory is left alone ---
echo ""
echo "Test 2: each script's own loop leaves an existing skill directory alone"
for script in $SCRIPTS; do
  out="$TMPDIR_BASE/t2-$script"
  mkdir -p "$out/fleet-helper"
  echo "custom content" > "$out/fleet-helper/SKILL.md"
  counts=$(run_skill_loop "$script" "$out" hu)
  if [ "${counts#* }" = "1" ]; then
    pass "$script: 1 existing skill skipped"
  else
    fail "$script: expected 1 skipped, got '${counts#* }'"
  fi
  if [ "$(cat "$out/fleet-helper/SKILL.md")" = "custom content" ] && [ "$(find "$out/fleet-helper" -type f | count_lines)" = "1" ]; then
    pass "$script: the operator's skill is unchanged, nothing added to it"
  else
    fail "$script: the operator's skill directory was changed"
  fi
done

# --- Test 3: seed-scheduled-tasks applies template substitution ---
echo ""
echo "Test 3: seed-scheduled-tasks template substitution"
SCHED_TARGET="$TMPDIR_BASE/t3-sched"
mkdir -p "$SCHED_TARGET"
SEED_SCHED_DIR="$INSTALL_DIR/seed-scheduled-tasks"
MAIN_AGENT_ID="testbot"
BOT_NAME="TestBot"
OWNER_NAME="Tester"

for tpl in "$SEED_SCHED_DIR"/*/; do
  [ -d "$tpl" ] || continue
  task_name=$(basename "$tpl")
  target="$SCHED_TARGET/$task_name"
  mkdir -p "$target"
  for f in "$tpl"*; do
    [ -f "$f" ] || continue
    sed -e "s/{{MAIN_AGENT_ID}}/$MAIN_AGENT_ID/g" \
        -e "s/{{BOT_NAME}}/$BOT_NAME/g" \
        -e "s/{{OWNER_NAME}}/$OWNER_NAME/g" \
        -e "s|{{INSTALL_DIR}}|/opt/testbot|g" \
        "$f" > "$target/$(basename "$f")"
  done
done

if [ -f "$SCHED_TARGET/kanban-audit/SKILL.md" ]; then
  pass "kanban-audit/SKILL.md created"
else
  fail "kanban-audit/SKILL.md missing"
fi

if [ -f "$SCHED_TARGET/kanban-audit/task-config.json" ]; then
  pass "kanban-audit/task-config.json created"
else
  fail "kanban-audit/task-config.json missing"
fi

if grep -q '"testbot"' "$SCHED_TARGET/kanban-audit/task-config.json"; then
  pass "MAIN_AGENT_ID substituted in task-config.json"
else
  fail "MAIN_AGENT_ID NOT substituted in task-config.json"
fi

# SHTEST807: this assert used to grep for '/opt/testbot/store/claudeclaw.db',
# a recipe-content string that #870 rewrote away (sqlite3 paths -> HTTP API), so
# it failed on every current tree. Assert the substitution MECHANISM, not the
# recipe text, so the next recipe rewrite cannot break it again.
if grep -q '/opt/testbot/' "$SCHED_TARGET/kanban-audit/SKILL.md"; then
  pass "INSTALL_DIR substituted in SKILL.md"
else
  fail "INSTALL_DIR NOT substituted in SKILL.md"
fi
if ! grep -rq '{{' "$SCHED_TARGET"; then
  pass "no unsubstituted {{placeholder}} left anywhere in seeded output"
else
  fail "unsubstituted {{placeholder}} left in seeded output: $(grep -rl '{{' "$SCHED_TARGET" | head -2 | tr '\n' ' ')"
fi

# Same trap as SHTEST807 one assert up, and it caught this one too: this used to
# grep for "skip ha assignee='testbot'", a sentence 827491c rewrote away when the
# shipped prompts were refreshed. The test then failed on every tree since, for a
# reason that had nothing to do with substitution. Assert the MECHANISM: the slug
# reached SKILL.md and no raw placeholder survived.
if grep -q 'testbot' "$SCHED_TARGET/kanban-audit/SKILL.md" \
   && ! grep -q '{{MAIN_AGENT_ID}}' "$SCHED_TARGET/kanban-audit/SKILL.md"; then
  pass "MAIN_AGENT_ID substituted in SKILL.md"
else
  fail "MAIN_AGENT_ID NOT substituted in SKILL.md"
fi

# No raw placeholders remain
if grep -q '{{MAIN_AGENT_ID}}' "$SCHED_TARGET/kanban-audit/task-config.json" 2>/dev/null; then
  fail "raw {{MAIN_AGENT_ID}} placeholder remains in task-config.json"
else
  pass "no raw placeholders in task-config.json"
fi

if grep -q '{{INSTALL_DIR}}' "$SCHED_TARGET/kanban-audit/SKILL.md" 2>/dev/null; then
  fail "raw {{INSTALL_DIR}} placeholder remains in SKILL.md"
else
  pass "no raw placeholders in SKILL.md"
fi

# --- Test 4: seed-scheduled-tasks skips existing (full copy-loop) ---
echo ""
echo "Test 4: seed-scheduled-tasks skips existing (full loop)"
SCHED_TARGET2="$TMPDIR_BASE/t4-sched"
# Pre-create EVERY existing seed template so the skip-existing path covers them
# all (the test asserts 0 newly seeded). Robust to new templates being added.
for tpl in "$SEED_SCHED_DIR"/*/; do [ -d "$tpl" ] && mkdir -p "$SCHED_TARGET2/$(basename "$tpl")"; done
echo "custom" > "$SCHED_TARGET2/kanban-audit/task-config.json"

SCHED_NEW=0
SCHED_SKIP=0
for tpl in "$SEED_SCHED_DIR"/*/; do
  [ -d "$tpl" ] || continue
  task_name=$(basename "$tpl")
  target="$SCHED_TARGET2/$task_name"
  if [ -d "$target" ]; then
    SCHED_SKIP=$((SCHED_SKIP + 1))
    continue
  fi
  mkdir -p "$target"
  for f in "$tpl"*; do
    [ -f "$f" ] || continue
    sed -e "s/{{MAIN_AGENT_ID}}/testbot/g" \
        -e "s/{{BOT_NAME}}/TestBot/g" \
        -e "s/{{OWNER_NAME}}/Tester/g" \
        -e "s|{{INSTALL_DIR}}|/opt/testbot|g" \
        "$f" > "$target/$(basename "$f")"
  done
  SCHED_NEW=$((SCHED_NEW + 1))
done

if [ "$SCHED_SKIP" -ge 1 ]; then
  pass "skipped $SCHED_SKIP existing scheduled tasks"
else
  fail "expected >= 1 skipped, got $SCHED_SKIP"
fi

if [ "$SCHED_NEW" -eq 0 ]; then
  pass "no new tasks seeded (all existed)"
else
  fail "expected 0 new tasks, got $SCHED_NEW"
fi

EXISTING=$(cat "$SCHED_TARGET2/kanban-audit/task-config.json")
if [ "$EXISTING" = "custom" ]; then
  pass "existing scheduled task config preserved"
else
  fail "existing scheduled task config was overwritten"
fi

# --- Test 5: state-file init ---
echo ""
echo "Test 5: kanban-audit state-file initialization"
STATE_DIR="$TMPDIR_BASE/t5-store"
mkdir -p "$STATE_DIR"
STATE_FILE="$STATE_DIR/kanban-audit-state.json"

# Simulate: new task was seeded (SCHED_NEW > 0), state file doesn't exist
if [ ! -f "$STATE_FILE" ]; then
  echo '{"last_audit_at":null}' > "$STATE_FILE"
fi

if [ -f "$STATE_FILE" ]; then
  pass "state file created"
else
  fail "state file not created"
fi

STATE_CONTENT=$(cat "$STATE_FILE")
if echo "$STATE_CONTENT" | grep -q '"last_audit_at":null'; then
  pass "state file has correct initial content"
else
  fail "state file content unexpected: $STATE_CONTENT"
fi

# Second run: state file already exists, should NOT be overwritten
echo '{"last_audit_at":1700000000}' > "$STATE_FILE"
# Re-run the guard
if [ ! -f "$STATE_FILE" ]; then
  echo '{"last_audit_at":null}' > "$STATE_FILE"
fi
STATE_CONTENT2=$(cat "$STATE_FILE")
if echo "$STATE_CONTENT2" | grep -q '"last_audit_at":1700000000'; then
  pass "existing state file preserved on second run"
else
  fail "existing state file was overwritten"
fi

# --- Summary ---
echo ""
echo "================="
TOTAL=$((PASS + FAIL))
echo "Results: $PASS/$TOTAL passed"
if [ "$FAIL" -gt 0 ]; then
  echo "FAILED: $FAIL tests"
  exit 1
fi
echo "All tests passed."
