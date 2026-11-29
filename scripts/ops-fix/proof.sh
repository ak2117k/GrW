#!/usr/bin/env bash
# Proof for the ops-fix reviewer (spec §6 step 6), run by .github/workflows/ops-fix.yml:
# the touched apps/api specs must PASS on the fix and FAIL on the old code (new tests kept,
# source files put back to <base>), plus type-check lines for the touched files only.
# Usage: proof.sh <base-sha> <changed-files.txt> <out.txt>   (run from the repo root; always exits 0)
#        proof.sh - <changed-files.txt> <out.txt>            touched specs on HEAD only -> SPECS=PASS|FAIL
set -uo pipefail
base="$1"; changed="$2"; out="$3"
mapfile -t files < <(grep -v '^\s*$' "$changed" 2>/dev/null || true)

specs=(); srcs=()
for f in "${files[@]}"; do
  case "$f" in
    apps/api/*.spec.ts) specs+=("$f") ;;
    apps/api/*.ts)
      srcs+=("$f")
      sib="${f%.ts}.spec.ts"
      [ -f "$sib" ] && specs+=("$sib")
      ;;
  esac
done
mapfile -t specs < <(printf '%s\n' "${specs[@]}" | grep -v '^$' | sort -u)

run_specs() {
  local abs=()
  for s in "${specs[@]}"; do [ -f "$s" ] && abs+=("$PWD/$s"); done
  [ "${#abs[@]}" -eq 0 ] && return 99
  (cd apps/api && npx --no-install jest --ci --maxWorkers=2 "${abs[@]}") > "$1" 2>&1
}

{
  echo "touched files: ${files[*]:-none}"
  echo "touched specs: ${specs[*]:-none}"
  if [ "${#specs[@]}" -eq 0 ]; then
    echo "PROOF=NO_RUNNABLE_SPEC (no apps/api spec touched)"
  elif [ "$base" = "-" ]; then
    # Merge-time re-run (ops-fix-merge.yml): touched specs on the rebased head only.
    run_specs "$RUNNER_TEMP/specs.log"; rc=$?
    tail -n 40 "$RUNNER_TEMP/specs.log"
    if [ "$rc" -eq 0 ]; then echo "SPECS=PASS"; else echo "SPECS=FAIL (jest exit $rc)"; fi
  else
    run_specs "$RUNNER_TEMP/proof-new.log"; new=$?
    echo "--- on the fix: jest exit $new"; tail -n 40 "$RUNNER_TEMP/proof-new.log"
    for f in "${srcs[@]}"; do
      if git cat-file -e "$base:$f" 2>/dev/null; then git show "$base:$f" > "$f"; else rm -f "$f"; fi
    done
    run_specs "$RUNNER_TEMP/proof-old.log"; old=$?
    echo "--- on the old code (new tests kept): jest exit $old"; tail -n 40 "$RUNNER_TEMP/proof-old.log"
    [ "${#srcs[@]}" -gt 0 ] && git checkout HEAD -- "${srcs[@]}"
    if [ "$new" -eq 0 ] && [ "$old" -ne 0 ]; then echo "PROOF=OK (fails before, passes after)";
    elif [ "$new" -ne 0 ]; then echo "PROOF=FAILS_ON_FIX";
    else echo "PROOF=PASSES_ON_OLD_CODE (the test does not pin the failure)"; fi
  fi
  ts=(); for f in "${files[@]}"; do case "$f" in apps/api/*.ts) ts+=("$(basename "$f")") ;; esac; done
  if [ "${#ts[@]}" -gt 0 ]; then
    pattern="$(printf '%s|' "${ts[@]}" | sed 's/[.]/\\./g; s/|$//')"
    echo "--- tsc errors in touched files:"
    npx --no-install tsc --noEmit -p apps/api/tsconfig.json 2>&1 | grep "error TS" | grep -E "$pattern" || echo "none"
  fi
} > "$out" 2>&1
exit 0
