# PyInstaller spec for Decompass — builds a single-file Windows .exe.
#
# Build:   pyinstaller Decompass.spec
# Output:  dist/Decompass.exe
#
# templates/ and static/ are bundled as data (Flask reads them at runtime, so
# they are NOT picked up automatically). app.py's resource_path() locates them
# inside the unpacked bundle (sys._MEIPASS) at run time.
#
# pymongo/bson pull in some submodules dynamically; hiddenimports below cover
# the ones PyInstaller's static analysis can miss.

block_cipher = None

a = Analysis(
    ['app.py'],
    pathex=[],
    binaries=[],
    datas=[
        ('templates', 'templates'),
        ('static', 'static'),
    ],
    hiddenimports=[
        'pymongo',
        'bson',
        'dns',          # mongodb+srv:// URIs resolve via dnspython
        'waitress',     # used by --serve (background mode)
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.zipfiles,
    a.datas,
    [],
    name='Decompass',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,        # keep the console: it prints the URL and any errors
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon='decompass.ico',
)
