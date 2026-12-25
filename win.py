"""Makes the window a Windows app of its own: own icon, own taskbar button, own shortcut.

The window is drawn by Edge or Chrome, so without this the taskbar shows the browser's logo,
and a pinned button would open the browser instead of Meterhead.
"""
import ctypes, os, shutil, subprocess, sys, time
from ctypes import wintypes as w
from pathlib import Path

HERE = Path(__file__).resolve().parent
ICON, APP_ID = HERE / 'icon.ico', 'Meterhead.App'


class GUID(ctypes.Structure):
    _fields_ = [('a', ctypes.c_uint32), ('b', ctypes.c_uint16), ('c', ctypes.c_uint16), ('d', ctypes.c_ubyte * 8)]

    def __init__(self, s):
        super().__init__()
        ctypes.oledll.ole32.CLSIDFromString(s, ctypes.byref(self))


class KEY(ctypes.Structure):
    _fields_ = [('fmt', GUID), ('pid', ctypes.c_uint32)]


class VARIANT(ctypes.Structure):
    _fields_ = [('vt', ctypes.c_uint16), ('r', ctypes.c_uint16 * 3), ('s', ctypes.c_wchar_p), ('pad', ctypes.c_void_p)]


def launcher():
    return shutil.which('pythonw') or str(Path(sys.executable).with_name('pythonw.exe'))


def set_properties(store, values):
    """IPropertyStore: slot 6 is SetValue, 7 is Commit, 2 is Release."""
    table = ctypes.cast(store, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
    put = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, ctypes.POINTER(KEY), ctypes.POINTER(VARIANT))(table[6])
    for pid, text in values:
        key = KEY(GUID('{9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}'), pid)
        put(store, ctypes.byref(key), ctypes.byref(VARIANT(vt=31, s=text)))
    ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p)(table[7])(store)
    ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(table[2])(store)


def short(p):
    """The 8.3 form of a path: Windows refuses window properties much over 260 characters."""
    b = ctypes.create_unicode_buffer(1024)
    return b.value if ctypes.windll.kernel32.GetShortPathNameW(str(p), b, 1024) else str(p)


STORE = '{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}'


def windows():
    found, user = [], ctypes.windll.user32

    @ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def each(h, _):
        title, kind = ctypes.create_unicode_buffer(80), ctypes.create_unicode_buffer(80)
        user.GetWindowTextW(h, title, 80)
        user.GetClassNameW(h, kind, 80)
        if title.value == 'Meterhead' and kind.value.startswith('Chrome_WidgetWin') and user.IsWindowVisible(h):
            found.append(h)
        return True
    user.EnumWindows(each, 0)
    return found


def dress(h):
    ctypes.windll.ole32.CoInitialize(None)
    store, iid = ctypes.c_void_p(), GUID(STORE)
    ctypes.oledll.shell32.SHGetPropertyStoreForWindow(w.HWND(h), ctypes.byref(iid), ctypes.byref(store))
    set_properties(store, [(2, f'"{launcher()}" "{short(HERE / "app.py")}"'), (3, f'{short(ICON)},0'), (4, 'Meterhead'), (5, APP_ID)])
    user = ctypes.windll.user32
    user.LoadImageW.restype = w.HANDLE
    user.SendMessageTimeoutW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM, w.UINT, w.UINT, ctypes.c_void_p]
    for which, size in ((0, 16), (1, 32)):
        icon = user.LoadImageW(None, str(ICON), 1, size, size, 0x10)
        if icon:
            user.SendMessageTimeoutW(h, 0x80, which, icon, 2, 1000, None)


def watch():
    """Dress every Meterhead window as it opens."""
    done = set()
    while True:
        try:
            now = set(windows())
            for h in now - done:
                dress(h)
            done = now
        except OSError as e:        # the window may have closed meanwhile; try the next one
            print('Could not set the taskbar icon:', e)
            done = set(windows())
        time.sleep(1)


def shortcut(home=HERE):
    """Put a Meterhead shortcut on the desktop."""
    env = {**os.environ, 'MH_EXE': launcher(), 'MH_APP': str(home / 'app.py'), 'MH_DIR': str(home), 'MH_ICON': f'{home / ICON.name},0'}
    script = ("$p=Join-Path ([Environment]::GetFolderPath('Desktop')) 'Meterhead.lnk';"
              "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($p);"
              "$s.TargetPath=$env:MH_EXE;$s.Arguments='\"'+$env:MH_APP+'\"';$s.WorkingDirectory=$env:MH_DIR;"
              "$s.IconLocation=$env:MH_ICON;$s.Description='What your AI tools would cost, live';$s.Save();$p")
    r = subprocess.run(['powershell', '-NoProfile', '-Command', script], env=env, capture_output=True, text=True, check=True)
    path = r.stdout.strip()
    ctypes.windll.ole32.CoInitialize(None)
    store, iid = ctypes.c_void_p(), GUID(STORE)
    ctypes.oledll.shell32.SHGetPropertyStoreFromParsingName(ctypes.c_wchar_p(path), None, 2, ctypes.byref(iid), ctypes.byref(store))
    set_properties(store, [(5, APP_ID)])       # so the shortcut and the window share one button
    return path


if __name__ == '__main__':
    print('Created', shortcut())
