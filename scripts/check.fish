# Run typecheck and tests in parallel.

set tdir (mktemp -d --suffix=-metacacaoml-output)
function cleanup
	# rm -rf $tdir
end

# unbuffer from package `expect` prevents tsc from detecting a redirection so
# that tsc writes color terminal control sequences to file.
unbuffer tsc &> $tdir/tsc-out.txt & set tsc_pid $last_pid
function tsc_exit_handler --on-process-exit $tsc_pid
	# Note: Even after waiting for $tsc_pid to terminate, this handler might not
	# have run yet and $tsc_status might not be set in time before reading.
	set -g tsc_status $argv[3]
end
unbuffer oxlint -c oxlintrc.jsonc &> $tdir/oxlint-out.txt & set oxlint_pid $last_pid
function oxlint_exit_handler --on-process-exit $oxlint_pid
	set -g oxlint_status $argv[3]
end

unbuffer deno lint -q &> $tdir/denolint-out.txt & set denolint_pid $last_pid
function denolint_exit_handler --on-process-exit $denolint_pid
	set -g denolint_status $argv[3]
end
unbuffer timeout 0.8s bun src/compiler/tes.ts &> $tdir/tests-out.txt & set tests_pid $last_pid
function tests_exit_handler --on-process-exit $tests_pid
	set -g tests_status $argv[3]
end

wait $tsc_pid
wait $oxlint_pid
wait $denolint_pid
cat $tdir/tsc-out.txt
if test $tsc_status -gt 0; cleanup; exit $tsc_status; end
# oxlint even with --silent --quiet still prints it found nothing
if test $oxlint_status -gt 0; cat $tdir/oxlint-out.txt; end
cat $tdir/denolint-out.txt
wait $tests_pid
cat $tdir/tests-out.txt
if test $oxlint_status -gt 0; cleanup; exit $oxlint_status; end
if test $denolint_status -gt 0; cleanup; exit $denolint_status; end
if test $tests_status -eq 124; echo "Timeout reached while running tests."; end
if test $tests_status -gt 0; cleanup; exit $tests_status; end

cleanup
# exit 0