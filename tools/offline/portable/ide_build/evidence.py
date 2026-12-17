"""Data-only build evidence. No signing, installing, network calls, or deployment."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path, PurePosixPath
import platform
import stat
import struct
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 512), b""):
            h.update(chunk)
    return h.hexdigest()


def local_path(name):
    p = PurePosixPath(name)
    require(bool(p.parts) and not p.is_absolute() and ".." not in p.parts and
            ":" not in name and "\\" not in name and name == p.as_posix(), "Unsafe path: " + name)
    return p


def windows_architecture(process_machine, native_machine, reported):
    """A worker label cannot establish that the current process is native."""
    known = {0x014C: "x86_32", 0x8664: "x86_64", 0x01C4: "arm", 0xAA64: "aarch64"}
    require(native_machine in known, "Unrecognized native Windows machine type")
    require(process_machine == 0, "An emulated Windows Python cannot verify a native build")
    detected = known[native_machine]
    require(not reported or reported == detected, "Windows architecture evidence disagrees")
    return detected


def native_windows_ids():
    # IsWow64Process2 reports both the emulation state and the native PE machine.
    # It does not depend on the optional PROCESSOR_* variables in a Bazel action.
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32.dll", use_last_error=True)
    current = kernel.GetCurrentProcess
    current.argtypes = []
    current.restype = wintypes.HANDLE
    identify = kernel.IsWow64Process2
    identify.argtypes = [wintypes.HANDLE, ctypes.POINTER(ctypes.c_ushort), ctypes.POINTER(ctypes.c_ushort)]
    identify.restype = wintypes.BOOL
    process_machine = ctypes.c_ushort()
    native_machine = ctypes.c_ushort()
    if not identify(current(), ctypes.byref(process_machine), ctypes.byref(native_machine)):
        raise ctypes.WinError(ctypes.get_last_error())
    return process_machine.value, native_machine.value


def host():
    system = {"Darwin": "macos", "Linux": "linux", "Windows": "windows"}.get(platform.system())
    require(system, "A native macOS, Linux or Windows system is required")
    machine = platform.machine().lower()
    cpu = {"amd64": "x86_64", "x64": "x86_64", "arm64": "aarch64", "i386": "x86_32",
           "i686": "x86_32", "x86": "x86_32", "armv7l": "armv7", "armv6l": "armv6",
           "ppc64el": "ppc64le", "loong64": "loongarch64"}.get(machine, machine)
    if system == "windows":
        process_machine, native_machine = native_windows_ids()
        cpu = windows_architecture(process_machine, native_machine, cpu)
    require(cpu, "Cannot determine the native architecture")
    return system + "-" + cpu


def check_host(requested):
    actual = host()
    require(requested in ("native", actual), f"Requested {requested}, running on {actual}. Use a matching worker")
    return actual


def binary_platform(path):
    """Inspect the artifact itself, independent of its name and build flags."""
    with path.open("rb") as handle:
        head = handle.read(64)
        require(len(head) == 64, f"Truncated executable {path.name}")
        if head[:4] == b"\x7fELF":
            require(head[4] in (1, 2) and head[5] in (1, 2), "Invalid ELF header")
            arch = int.from_bytes(head[18:20], "little" if head[5] == 1 else "big")
            table = {3: "x86_32", 62: "x86_64", 183: "aarch64", 40: "arm",
                     20: "ppc", 21: "ppc64le" if head[5] == 1 else "ppc64",
                     22: "s390x", 43: "sparc64", 258: "loongarch64",
                     8: "mips64" if head[4] == 2 else "mips32",
                     243: "riscv64" if head[4] == 2 else "riscv32"}
            require(arch in table, f"Unknown ELF machine {arch}")
            return "linux-" + table[arch]
        if head[:2] == b"MZ":
            handle.seek(struct.unpack_from("<I", head, 60)[0])
            pe = handle.read(6)
            require(pe[:4] == b"PE\0\0", "Missing PE signature")
            arch = int.from_bytes(pe[4:6], "little")
            table = {0x8664: "x86_64", 0x14C: "x86_32", 0xAA64: "aarch64", 0x1C4: "arm"}
            require(arch in table, f"Unknown PE machine {arch}")
            return "windows-" + table[arch]
        if head[:4] == b"\xcf\xfa\xed\xfe":
            cpu = struct.unpack_from("<I", head, 4)[0]
            require(cpu in (0x1000007, 0x100000C), "Unknown Mach-O architecture")
            return "macos-" + ("aarch64" if cpu == 0x100000C else "x86_64")
    raise ValueError("Expected a native executable: " + path.name)


def check_binary(path):
    actual = binary_platform(path)
    expected = host()
    require(actual == expected or (actual == "linux-arm" and expected in ("linux-armv6", "linux-armv7")),
            f"Wrong architecture in {path.name}: {actual} for {expected}")


def add_bytes(zipped, name, payload, executable=False):
    info = ZipInfo(local_path(name).as_posix(), (1980, 1, 1, 0, 0, 0))
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | (0o755 if executable else 0o644)) << 16
    zipped.writestr(info, payload, compress_type=ZIP_DEFLATED, compresslevel=6)


def write_archive(destination, payload, record):
    files = sorted(p for p in payload.rglob("*") if p.is_file())
    require(files and not any(p.is_symlink() for p in payload.rglob("*")), "Empty or linked payload")
    hashes = {}
    with ZipFile(destination, "x") as archive:
        for path in files:
            relative = path.relative_to(payload).as_posix()
            require(relative != "candidate.json", "Reserved manifest name")
            info = ZipInfo(local_path(relative).as_posix(), (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            mode = 0o755 if path.stat().st_mode & stat.S_IXUSR else 0o644
            info.external_attr = (stat.S_IFREG | mode) << 16
            info.compress_type = ZIP_DEFLATED
            h = hashlib.sha256()
            with archive.open(info, "w", force_zip64=True) as item, path.open("rb") as stream:
                for data in iter(lambda: stream.read(1024 * 512), b""):
                    h.update(data)
                    item.write(data)
            hashes[relative] = h.hexdigest()
        record = dict(record, files=hashes)
        add_bytes(archive, "candidate.json", json.dumps(record, indent=2, sort_keys=True).encode("utf-8"))


def inspect(path, project, variant, component, source_hash=None):
    with ZipFile(path) as archive:
        names = archive.namelist()
        require(len(names) == len(set(names)) and "candidate.json" in names, "Duplicate or missing member")
        manifest = json.loads(archive.read("candidate.json"))
        expected = {"project": project, "variant": variant, "component": component, "platform": host()}
        for key, value in expected.items():
            require(manifest.get(key) == value, f"Candidate {key} differs from {value}")
        require(manifest.get("publication") == "disabled", "Unexpected publication state")
        if source_hash is not None:
            require(manifest.get("input_sha256") == source_hash, "Different source inputs")
        hashes = manifest["files"]
        require(hashes and set(names) == set(hashes) | {"candidate.json"}, "Incorrect file list")
        for name, expected_hash in hashes.items():
            local_path(name)
            h = hashlib.sha256()
            with archive.open(name) as stream:
                for data in iter(lambda: stream.read(1024 * 512), b""):
                    h.update(data)
            require(h.hexdigest() == expected_hash, "Bad digest: " + name)
    return dict(expected, sha256=digest(path), bytes=path.stat().st_size, inputs=manifest["input_sha256"])


def summarize_lcov(path):
    """Count unique instrumented lines, functions and branches, preserving zero-hit entries."""
    locations = {"lines": {}, "functions": {}, "branches": {}}
    file = None
    for line in path.read_text(encoding="utf-8").splitlines():
        if line == "end_of_record":
            file = None
            continue
        kind, _, fields = line.partition(":")
        if kind == "SF":
            file = fields.replace("\\", "/")
        elif kind in {"DA", "FNDA", "BRDA"}:
            require(file, "LCOV entry outside a source record")
            if kind == "DA":
                pos, count, *_ = fields.split(",")
                label = "lines"
            elif kind == "FNDA":
                count, pos = fields.split(",", 1)
                label = "functions"
            else:
                pos, count = fields.rsplit(",", 1)
                label = "branches"
            covered = int(count if count != "-" else 0) > 0
            locations[label][file, pos] = locations[label].get((file, pos), False) or covered
    require(locations["lines"], "No executable lines recorded")
    return {label: {"covered": sum(points.values()), "total": len(points)} if points else None
            for label, points in locations.items()}


def summarize_go(path):
    blocks = {}
    for line in path.read_text(encoding="utf-8").splitlines()[1:]:
        if not line:
            continue
        position, size, hits = line.rsplit(" ", 2)
        blocks[position] = (int(size), int(hits) > 0 or blocks.get(position, (0, False))[1])
    count = sum(size for size, _ in blocks.values())
    require(count > 0, "No Go statements recorded")
    return {"statements": {"covered": sum(size for size, hit in blocks.values() if hit), "total": count}}
