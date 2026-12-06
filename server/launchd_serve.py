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
    """Look up the listening socket that launchd passed to this process.

    Calls the macOS `launch_activate_socket` C function through ctypes.

    Args:
        name: Socket name as bytes; must equal the key under the LaunchAgent
            plist's `Sockets` dictionary. Default b"Listeners".

    Returns:
        int | None: The file descriptor of the first socket launchd supplied
        (only the first is used if there are several), or None when launchd
        returned a non-zero status or zero sockets, or when any exception
        occurs (for example the function is unavailable because the process
        was not started by launchd or the platform is not macOS). Never
        raises.
    """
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
    """Start uvicorn serving `server.app:app` on the right socket.

    If `_launchd_socket_fd()` returns a descriptor, uvicorn serves on that
    inherited socket; otherwise it binds host 127.0.0.1, port 8788. Log level
    is "info" in both cases and a one-line status message is printed first.
    Blocks until uvicorn exits.

    Returns:
        None.
    """
    fd = _launchd_socket_fd()
    if fd is not None:
        print(f"[readaloud] socket-activated by launchd (fd={fd})", flush=True)
        uvicorn.run("server.app:app", fd=fd, log_level="info")
    else:
        print("[readaloud] no launchd socket — binding 127.0.0.1:8788", flush=True)
        uvicorn.run("server.app:app", host="127.0.0.1", port=8788, log_level="info")


if __name__ == "__main__":
    main()
