while true
	clear
	fish --no-config check.fish
	inotifywait -q -e modify,create,delete,move -r .; or exit
end