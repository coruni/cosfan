"""Serialize duplicate work without blocking unrelated files."""
import threading
from weakref import WeakValueDictionary


_guard = threading.Lock()
_locks = WeakValueDictionary()


def task_lock(stage, key):
    # Holders and waiters keep the lock alive until the last user leaves.
    with _guard:
        lock = _locks.get((stage, key))
        if lock is None:
            lock = threading.Lock()
            _locks[stage, key] = lock
        return lock
