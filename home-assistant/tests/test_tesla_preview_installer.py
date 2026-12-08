"""Run the release installer against isolated fake Home Assistant installations."""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


INSTALLER = Path(__file__).resolve().parents[2] / 'scripts' / 'install-tesla-preview-ha.py'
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


class TeslaPreviewInstallerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.release = self.root / 'release'
        self.source = self.release / 'Home-Assistant' / 'config'
        self.config = self.root / 'config'
        self.config.mkdir()
        self.originals = {
            'configuration.yaml': b'homeassistant:\n  packages: !include_dir_named packages\n# private original\n',
            'packages/ess_shadow.yaml': b'# old settings\n',
            'custom_components/ess_tesla_soc/__init__.py': b'# old bridge\n',
            'custom_templates/ess_shadow.jinja': b'old template\n',
            'custom_components/unrelated/__init__.py': b'# unrelated integration\n',
        }
        self.original_modes = {}
        self.original_owners = {}
        for index, (relative, content) in enumerate(self.originals.items()):
            destination = self.config / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(content)
            destination.chmod(0o640 if index % 2 else 0o600)
            self.original_modes[relative] = stat.S_IMODE(destination.stat().st_mode)
            self.original_owners[relative] = (destination.stat().st_uid, destination.stat().st_gid)
        self.new_contents = {}
        for relative in FILES:
            source = self.source / relative
            source.parent.mkdir(parents=True, exist_ok=True)
            content = b'VALUE = "new release"\n' if source.suffix == '.py' else b'new release\n'
            source.write_bytes(content)
            self.new_contents[relative] = content
        self.fake_modules = self.root / 'fake-modules'
        fake_ha = self.fake_modules / 'homeassistant'
        fake_ha.mkdir(parents=True)
        (fake_ha / '__init__.py').write_text('')
        (fake_ha / '__main__.py').write_text(
            'import json, os, pathlib, sys\n'
            'pathlib.Path(os.environ["INSTALLER_CHECK_TRACE"]).write_text(json.dumps(sys.argv[1:]))\n'
            'print("private configuration check output")\n'
            'sys.exit(7 if os.environ.get("INSTALLER_CHECK_REJECT") == "1" else 0)\n'
        )
        self.trace = self.root / 'configuration-check.json'
        self.environment = {**os.environ, 'PYTHONPATH': str(self.fake_modules),
                            'INSTALLER_CHECK_TRACE': str(self.trace)}

    def run_installer(self, *, reject=False, explicit_source=False, user=None):
        self.release.mkdir(parents=True, exist_ok=True)
        executable = self.release / 'install-tesla-preview-ha.py'
        shutil.copy2(INSTALLER, executable)
        command = [sys.executable, str(executable), '--config', str(self.config)]
        if explicit_source:
            command.extend(['--source', str(self.source)])
        environment = {**self.environment, 'INSTALLER_CHECK_REJECT': '1' if reject else '0'}
        identity = {'user': user, 'group': user, 'extra_groups': []} if user is not None else {}
        return subprocess.run(command, capture_output=True, text=True, env=environment, check=False, **identity)

    def assert_original_installation(self):
        for relative, content in self.originals.items():
            with self.subTest(relative=relative):
                destination = self.config / relative
                self.assertEqual(destination.read_bytes(), content)
                self.assertEqual(stat.S_IMODE(destination.stat().st_mode), self.original_modes[relative])
                self.assertEqual((destination.stat().st_uid, destination.stat().st_gid), self.original_owners[relative])
        for relative in set(FILES) - self.originals.keys():
            self.assertFalse((self.config / relative).exists(), relative)

    def backup(self):
        backups = list((self.config / '.ess-preview-backups').iterdir())
        self.assertEqual(len(backups), 1)
        self.assertEqual(stat.S_IMODE(backups[0].stat().st_mode), 0o700)
        return backups[0]

    def test_update_preserves_site_configuration_other_components_modes_and_private_backup(self):
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr)
        for relative in FILES:
            self.assertEqual((self.config / relative).read_bytes(), self.new_contents[relative])
            if relative in self.original_modes:
                self.assertEqual(stat.S_IMODE((self.config / relative).stat().st_mode), self.original_modes[relative])
                self.assertEqual(((self.config / relative).stat().st_uid, (self.config / relative).stat().st_gid),
                                 self.original_owners[relative])
        for relative in ('configuration.yaml', 'custom_components/unrelated/__init__.py'):
            self.assertEqual((self.config / relative).read_bytes(), self.originals[relative])
            self.assertEqual(stat.S_IMODE((self.config / relative).stat().st_mode), self.original_modes[relative])
        backup = self.backup()
        for relative in set(FILES) & self.originals.keys():
            self.assertEqual((backup / relative).read_bytes(), self.originals[relative])
            self.assertEqual(stat.S_IMODE((backup / relative).stat().st_mode), self.original_modes[relative])
        self.assertEqual(json.loads(self.trace.read_text()), ['--script', 'check_config', '-c', str(self.config)])
        self.assertIn(str(backup), result.stdout)
        self.assertIn('restart', result.stdout.lower())
        self.assertNotIn('private configuration check output', result.stdout + result.stderr)
        self.assertIn('private configuration check output', (backup / 'check-config.log').read_text())
        self.assertEqual(list(self.source.rglob('__pycache__')), [])

    def test_failed_check_restores_originals_and_removes_all_new_files(self):
        result = self.run_installer(reject=True, explicit_source=True)
        self.assertNotEqual(result.returncode, 0)
        self.assert_original_installation()
        backup = self.backup()
        self.assertTrue(self.trace.exists())
        self.assertIn('private configuration check output', (backup / 'check-config.log').read_text())
        self.assertNotIn('private configuration check output', result.stdout + result.stderr)
        self.assertIn('restored', result.stderr.lower())
        self.assertIn(str(backup), result.stderr)

    def test_missing_source_or_invalid_python_is_rejected_before_any_installation_write(self):
        for relative, replacement in [('custom_components/ess_tesla_soc/README.md', None),
                                      ('custom_components/ess_tesla_soc/refresh.py', b'def broken(:\n')]:
            with self.subTest(relative=relative):
                source = self.source / relative
                original = source.read_bytes()
                if replacement is None:
                    source.unlink()
                else:
                    source.write_bytes(replacement)
                result = self.run_installer()
                self.assertNotEqual(result.returncode, 0)
                self.assert_original_installation()
                self.assertFalse((self.config / '.ess-preview-backups').exists())
                self.assertFalse(self.trace.exists())
                source.write_bytes(original)

    def test_initial_installations_are_refused_without_changing_any_existing_file(self):
        for relative in ('configuration.yaml', 'packages/ess_shadow.yaml',
                         'custom_components/ess_tesla_soc/__init__.py'):
            with self.subTest(relative=relative):
                missing = self.config / relative
                missing.unlink()
                result = self.run_installer()
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(missing.exists())
                self.assertFalse((self.config / '.ess-preview-backups').exists())
                self.assertFalse(self.trace.exists())
                missing.write_bytes(self.originals[relative])
                missing.chmod(self.original_modes[relative])
                self.assert_original_installation()

    def test_destination_symlink_cannot_redirect_an_allowlisted_write(self):
        destination = self.config / 'custom_components/ess_tesla_soc/source.py'
        outside = self.root / 'outside.py'
        outside.write_bytes(b'# private outside file\n')
        destination.symlink_to(outside)
        result = self.run_installer()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(outside.read_bytes(), b'# private outside file\n')
        self.assertTrue(destination.is_symlink())
        self.assertFalse((self.config / '.ess-preview-backups').exists())
        self.assertFalse(self.trace.exists())

    def use_alternate_group(self):
        groups = [group for group in os.getgroups() if group != os.getegid()]
        if not groups:
            self.skipTest('No supplementary group available for a real ownership change.')
        relative = 'packages/ess_shadow.yaml'
        destination = self.config / relative
        os.chown(destination, -1, groups[0])
        self.original_owners[relative] = (os.geteuid(), groups[0])
        return destination

    def test_update_preserves_existing_group_that_differs_from_the_installer_group(self):
        destination = self.use_alternate_group()
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((destination.stat().st_uid, destination.stat().st_gid),
                         self.original_owners['packages/ess_shadow.yaml'])

    def test_rollback_preserves_existing_group_that_differs_from_the_installer_group(self):
        self.use_alternate_group()
        result = self.run_installer(reject=True)
        self.assertNotEqual(result.returncode, 0)
        self.assert_original_installation()

    @unittest.skipUnless(os.geteuid() == 0, 'Requires root to assign the HA service uid/gid.')
    def test_root_update_preserves_service_uid_gid_and_restricted_permissions(self):
        for relative in set(FILES) & self.originals.keys():
            os.chown(self.config / relative, 568, 568)
            self.original_owners[relative] = (568, 568)
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stderr)
        for relative in set(FILES) & self.originals.keys():
            metadata = (self.config / relative).stat()
            self.assertEqual((metadata.st_uid, metadata.st_gid), (568, 568))
            self.assertEqual(stat.S_IMODE(metadata.st_mode), self.original_modes[relative])

    @unittest.skipUnless(os.geteuid() == 0, 'Requires root to assign the HA service uid/gid.')
    def test_root_rollback_preserves_service_uid_gid_and_restricted_permissions(self):
        for relative in set(FILES) & self.originals.keys():
            os.chown(self.config / relative, 568, 568)
            self.original_owners[relative] = (568, 568)
        result = self.run_installer(reject=True)
        self.assertNotEqual(result.returncode, 0)
        self.assert_original_installation()

    @unittest.skipUnless(os.geteuid() == 0, 'Requires root to create a foreign-owned file and drop privileges.')
    def test_nonroot_refuses_foreign_owner_before_creating_any_configuration_backup(self):
        self.root.chmod(0o755)
        self.config.chmod(0o777)
        os.chown(self.config / 'packages/ess_shadow.yaml', 568, 568)
        result = self.run_installer(user=65534)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('owner/group', result.stderr)
        self.assertFalse((self.config / '.ess-preview-backups').exists())
        self.assertFalse(self.trace.exists())
        for relative, content in self.originals.items():
            self.assertEqual((self.config / relative).read_bytes(), content)


if __name__ == '__main__':
    unittest.main()
