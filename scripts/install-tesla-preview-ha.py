#!/usr/bin/env python3
"""Update an existing Tesla preview installation, checking and rolling back safely."""

import argparse
from datetime import datetime, timezone
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile


FILES = (
    'packages/ess_shadow.yaml',
    'custom_templates/ess_shadow.jinja',
    'custom_components/ess_tesla_soc/__init__.py',
    'custom_components/ess_tesla_soc/source.py',
    'custom_components/ess_tesla_soc/refresh.py',
    'custom_components/ess_tesla_soc/services.yaml',
    'custom_components/ess_tesla_soc/manifest.json',
    'custom_components/ess_tesla_soc/README.md',
)
REQUIRED_EXISTING = ('configuration.yaml', 'packages/ess_shadow.yaml',
                     'custom_components/ess_tesla_soc/__init__.py')


class InstallError(Exception):
    """A fixed diagnostic that contains no configuration contents."""


def checked_path(root, relative, *, required=False):
    """Reject links or non-directory parents before any allowlisted write."""
    current = root
    parts = Path(relative).parts
    for index, part in enumerate(parts):
        current = current / part
        if current.is_symlink():
            raise InstallError('An installation path is a symbolic link; update refused.')
        if index < len(parts) - 1 and current.exists() and not current.is_dir():
            raise InstallError('An installation parent is not a directory; update refused.')
    if (required and not current.is_file()) or (current.exists() and not current.is_file()):
        raise InstallError('Required installation or release files are missing or invalid.')
    return current


def check_ownership_preservation(originals):
    """Reject impossible ownership changes before touching the configuration."""
    effective_uid = os.geteuid()
    groups = set(os.getgroups()) | {os.getegid()}
    owners = {metadata[1:] for metadata in originals.values() if metadata is not None}
    for uid, gid in owners:
        if effective_uid != 0 and (uid != effective_uid or gid not in groups):
            raise InstallError('Cannot preserve an existing owner/group; update refused before any configuration changes.')
        try:
            # This also detects a root process without permission to change ownership.
            with tempfile.TemporaryFile() as probe:
                os.fchown(probe.fileno(), uid, gid)
        except OSError:
            raise InstallError('Cannot preserve existing ownership; update refused before any configuration changes.') from None


def atomic_write(destination, content, mode, owner=None):
    descriptor, temporary = tempfile.mkstemp(prefix='.ess-preview-', dir=destination.parent)
    temporary = Path(temporary)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(content)
            stream.flush()
            if owner is not None:
                os.fchown(stream.fileno(), *owner)
            # chown may clear special permission bits, so restore the mode afterwards.
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def ensure_parent(destination, created_directories):
    missing = []
    parent = destination.parent
    while not parent.exists():
        missing.append(parent)
        parent = parent.parent
    for directory in reversed(missing):
        directory.mkdir(mode=0o755)
        created_directories.append(directory)


def install(source, config):
    """Return a private backup location; raise only sanitized installation errors."""
    source = source.resolve(strict=True)
    config = config.resolve(strict=True)
    if not source.is_dir() or not config.is_dir():
        raise InstallError('Source and configuration paths must be existing directories.')
    for relative in REQUIRED_EXISTING:
        checked_path(config, relative, required=True)

    contents = {}
    originals = {}
    for relative in FILES:
        path = checked_path(source, relative, required=True)
        contents[relative] = path.read_bytes()
        if path.suffix == '.py':
            try:
                compile(contents[relative], relative, 'exec', dont_inherit=True)
            except (SyntaxError, ValueError):
                raise InstallError('Release Python validation failed; no installation files changed.') from None
        destination = checked_path(config, relative)
        if destination.exists():
            metadata = destination.stat()
            originals[relative] = (stat.S_IMODE(metadata.st_mode), metadata.st_uid, metadata.st_gid)
        else:
            originals[relative] = None
    check_ownership_preservation(originals)

    backup_root = config / '.ess-preview-backups'
    if backup_root.is_symlink() or (backup_root.exists() and not backup_root.is_dir()):
        raise InstallError('The backup location is invalid; update refused.')
    backup_root.mkdir(mode=0o700, exist_ok=True)
    prefix = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ-')
    backup = Path(tempfile.mkdtemp(prefix=prefix, dir=backup_root))
    for relative in FILES:
        destination = config / relative
        if destination.exists():
            previous = backup / relative
            previous.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(destination, previous)

    replaced = []
    created_directories = []
    try:
        for relative in FILES:
            destination = config / relative
            ensure_parent(destination, created_directories)
            metadata = originals[relative]
            mode = metadata[0] if metadata is not None else 0o644
            atomic_write(destination, contents[relative], mode, metadata[1:] if metadata is not None else None)
            replaced.append(relative)

        # Keep all check output private: HA can include details from the user's configuration.
        result = subprocess.run([sys.executable, '-m', 'homeassistant', '--script', 'check_config', '-c', str(config)],
                                capture_output=True, check=False)
        (backup / 'check-config.log').write_bytes(b'STDOUT\n' + result.stdout + b'\nSTDERR\n' + result.stderr)
        if result.returncode:
            raise InstallError('Home Assistant configuration check failed.')
    except (Exception, KeyboardInterrupt) as error:
        restored = True
        for relative in reversed(replaced):
            try:
                destination = config / relative
                if originals[relative] is None:
                    destination.unlink(missing_ok=True)
                else:
                    metadata = originals[relative]
                    atomic_write(destination, (backup / relative).read_bytes(), metadata[0], metadata[1:])
            except OSError:
                restored = False
        for directory in reversed(created_directories):
            try:
                directory.rmdir()
            except OSError:
                pass
        if not (backup / 'check-config.log').exists():
            (backup / 'check-config.log').write_text('Update or configuration check could not complete.\n')
        outcome = 'Original files restored.' if restored else 'Restoration incomplete; restore from the backup before restarting.'
        raise InstallError(f'Update failed. {outcome} Backup: {backup}. See check-config.log.') from None
    return backup


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=Path(__file__).resolve().parent / 'Home-Assistant' / 'config',
                        help='Release files (default: Home-Assistant/config beside this installer).')
    parser.add_argument('--config', type=Path, default=Path('/config'), help='Existing HA configuration (default: /config).')
    arguments = parser.parse_args()
    try:
        backup = install(arguments.source, arguments.config)
    except InstallError as error:
        print(str(error), file=sys.stderr)
        return 1
    except OSError:
        print('Update could not start; check source/configuration paths and access permissions.', file=sys.stderr)
        return 1
    print(f'Update checked successfully. Backup: {backup}\nA Home Assistant restart is needed; this installer does not restart it.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
