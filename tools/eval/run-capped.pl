#!/usr/bin/perl
# run-capped.pl SECONDS cmd args... : run cmd in its own process group; after SECONDS kill the
# whole group and exit 124 (like timeout(1), which macOS does not ship). Otherwise exit with cmd's code.
use strict; use warnings;
use POSIX qw(setpgid);
my $secs = shift @ARGV;
die "usage: run-capped.pl SECONDS cmd...\n" unless defined $secs && @ARGV;
my $pid = fork();
die "fork: $!" unless defined $pid;
if ($pid == 0) { setpgid(0, 0); exec @ARGV or exit 127; }
setpgid($pid, $pid);
my $timed_out = 0;
$SIG{ALRM} = sub { $timed_out = 1; kill 'TERM', -$pid; sleep 3; kill 'KILL', -$pid; };
alarm $secs;
waitpid($pid, 0);
my $rc = $?;
alarm 0;
exit 124 if $timed_out;
exit($rc & 127 ? 128 + ($rc & 127) : $rc >> 8);
