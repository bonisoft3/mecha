
# Each long poll holds a socket for its 20 s, and past the soft limit Electric
# answers nothing until some end. The README says why it is stated here.
if [ "$(ulimit -Sn)" -lt 65536 ]; then
	if [ "$(ulimit -Hn)" -lt 65536 ]; then
		echo "electric: this host allows $(ulimit -Hn) open files, under the 65536 it is given elsewhere" >&2
		ulimit -Sn "$(ulimit -Hn)"
	else
		ulimit -Sn 65536
	fi
fi
