# Format files, run typecheck and tests in parallel.

fish --no-config format.fish

set tdir (mktemp -d --suffix=-metacacaoml-output)
function cleanup
	# rm -rf $tdir
end

# unbuffer from package `expect` prevents tsgo from detecting a redirection so
# that tsgo writes color terminal control sequences to file.
unbuffer tsgo &> $tdir/tsgo-out.txt & set tsgo_pid $last_pid
function tsgo_exit_handler --on-process-exit $tsgo_pid
	# Note: Even after waiting for $tsgo_pid to terminate, this handler might not
	# have run yet and $tsgo_status might not be set in time before reading.
	set -g tsgo_status $argv[3]
end
unbuffer oxlint -c oxlintrc.jsonc &> $tdir/oxlint-out.txt & set oxlint_pid $last_pid
function oxlint_exit_handler --on-process-exit $oxlint_pid
	set -g oxlint_status $argv[3]
end

unbuffer deno lint -q &> $tdir/denolint-out.txt & set denolint_pid $last_pid
unbuffer bun src/compiler/tes.ts &> $tdir/tests-out.txt & set tests_pid $last_pid

wait $tsgo_pid
wait $oxlint_pid
wait $denolint_pid
cat $tdir/tsgo-out.txt
if test $tsgo_status -gt 0; cleanup; exit $tsgo_status; end
# oxlint even with --silent --quiet still prints it found nothing
if test $oxlint_status -gt 0; cat $tdir/oxlint-out.txt; end
cat $tdir/denolint-out.txt
wait $tests_pid
cat $tdir/tests-out.txt

cleanup