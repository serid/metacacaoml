fish --no-config scripts/format.fish
fish --no-config scripts/check.fish
and echo "Running tests on Deno..."
and deno --allow-read src/compiler/tes.ts
return $status