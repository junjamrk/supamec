export const NATIVE_PTY_PYTHON_HELPER = `
import fcntl, os, pty, select, signal, struct, sys, termios

cols = int(os.environ.get("COLUMNS", "80"))
rows = int(os.environ.get("LINES", "24"))
winsize_path = os.environ.get("MEC_PTY_WINSIZE_FILE", "")
master, slave = pty.openpty()

def apply_winsize(r, c):
  try:
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
  except OSError:
    pass

apply_winsize(rows, cols)

def on_winch(_signum, _frame):
  if winsize_path:
    try:
      with open(winsize_path, "r") as f:
        parts = f.read().strip().split()
        if len(parts) == 2:
          apply_winsize(int(parts[0]), int(parts[1]))
    except Exception:
      pass

signal.signal(signal.SIGWINCH, on_winch)

pid = os.fork()
if pid == 0:
  os.setsid()
  try:
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
  except OSError:
    pass
  os.dup2(slave, 0)
  os.dup2(slave, 1)
  os.dup2(slave, 2)
  os.close(master)
  os.close(slave)
  os.execvp(sys.argv[1], sys.argv[1:])

os.close(slave)
in_open = True
while True:
  rlist = [master] + ([0] if in_open else [])
  try:
    r, _, _ = select.select(rlist, [], [], 0.05)
  except InterruptedError:
    continue
  if master in r:
    try:
      data = os.read(master, 4096)
    except OSError:
      data = b""
    if not data:
      break
    os.write(1, data)
  if 0 in r:
    data = os.read(0, 4096)
    if not data:
      in_open = False
      try:
        os.write(master, b"\\x04")
      except OSError:
        pass
    else:
      os.write(master, data)
  wpid, status = os.waitpid(pid, os.WNOHANG)
  if wpid == pid:
    while True:
      try:
        data = os.read(master, 4096)
      except OSError:
        break
      if not data:
        break
      os.write(1, data)
    os.close(master)
    sys.exit(os.waitstatus_to_exitcode(status))
`
