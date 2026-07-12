"""Entry point for on-demand (socket-activated) startup under launchd.

launchd owns the listening socket (see the LaunchAgent's `Sockets` key) and
starts this process only when a connection arrives on 127.0.0.1:8788. We
retrieve that inherited, already-bound socket via launch_activate_socket() and
hand its fd to uvicorn. Combined with the engine's idle self-shutdown, this
gives: server absent (RAM freed) while idle, auto-started on the next request.

Run by hand (no launchd) and it just binds 127.0.0.1:8788 itself.
"""

from __future__ import annotations

import ctypes
import ctypes.util

import uvicorn

_SOCKET_NAME = b"Listeners"  # must match the plist Sockets key


def _launchd_socket_fd(name: bytes = _SOCKET_NAME):
    """Return the fd of the launchd-activated listening socket, or None if not
    launched by launchd (run by hand)."""
    try:
        lib = ctypes.CDLL(ctypes.util.find_library("System"), use_errno=True)
        lib.launch_activate_socket.restype = ctypes.c_int
        lib.launch_activate_socket.argtypes = [
            ctypes.c_char_p,
            ctypes.POINTER(ctypes.POINTER(ctypes.c_int)),
            ctypes.POINTER(ctypes.c_size_t),
        ]
        lib.free.argtypes = [ctypes.c_void_p]
        fds = ctypes.POINTER(ctypes.c_int)()
        cnt = ctypes.c_size_t(0)
        rc = lib.launch_activate_socket(name, ctypes.byref(fds), ctypes.byref(cnt))
        if rc == 0 and cnt.value > 0:
            fd = int(fds[0])
            lib.free(fds)  # launchd malloc'd the array; free it (not the fd)
            return fd
    except Exception:
        pass
    return None


def main():
    fd = _launchd_socket_fd()
    if fd is not None:
        print(f"[readaloud] socket-activated by launchd (fd={fd})", flush=True)
        uvicorn.run("server.app:app", fd=fd, log_level="info")
    else:
        print("[readaloud] no launchd socket — binding 127.0.0.1:8788", flush=True)
        uvicorn.run("server.app:app", host="127.0.0.1", port=8788, log_level="info")


if __name__ == "__main__":
    main()
