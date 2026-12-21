"""Stage only the AYIN encrypted backup service independently of app releases.

Validate the file digest out of band before use. 'stage' fetches reviewed tools
only. 'configure' takes the public details and a single hidden credentials line
on a local tty. 'start' activates the service and timer. No release edits.
"""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess as sp
import sys
import termios
import urllib.request

REV = '34b613963b8465468deb133057a2661faf14ca8c'
DIGESTS = {
    'backup-common.sh': '248f21afb8f58b91321e40e5426c83185cf1b7070b8bd1a16fabacc10d809065',
    'backup-production.sh': '39c21dea7d7f56ec7e3f286c55fc42d88b4c9461b318d54fddc054ffde8f19d4',
    'r2-archive.py': '72448d4a50ee08109b6279d7d6ac6bcbe639cd9948db98f22457871decf1cae2',
    'systemd/ayin-postgres-backup.service': 'c086e9888f2d591866a8e0dbb7224286ccd5642fc020be39c9977a09fd3bd144',
    'systemd/ayin-postgres-backup.timer': '27a535eaa52423100afdf5502c5897bc6026461d8be6f5b790310503888e4bd1'
}
KIT = Path('/usr/local/lib/ayin-postgres-backup') / REV
CONF = Path('/home/ayin/env/backup.env')
BUCKET = 'ayin-production-db-backups'
SERVICE = 'ayin-postgres-backup'
UNITS = Path('/etc/systemd/system')


def check(valid, msg):
    if not valid:
        sys.exit(msg)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def verify():
    for name, expected in DIGESTS.items():
        path = KIT / name
        check(path.is_file() and not path.is_symlink() and path.stat().st_uid == 0
              and digest(path.read_bytes()) == expected, 'unverified backup tool')


def stage():
    sp.run(['/usr/bin/python3', '-I', '-c', 'import boto3'], check=True)
    for directory in (KIT.parent, KIT, KIT / 'systemd'):
        directory.mkdir(exist_ok=True, mode=0o755)
        check(not directory.is_symlink() and directory.stat().st_uid == 0 and
              not directory.stat().st_mode & 0o022, 'unsafe kit path')
    for name, expected in DIGESTS.items():
        target = KIT / name
        if not target.exists():
            url = f'https://raw.githubusercontent.com/eltx1/ayin/{REV}/deploy/postgres/{name}'
            with urllib.request.urlopen(url, timeout=20) as response:
                data = response.read(65536)
            check(digest(data) == expected, 'digest mismatch')
            with target.open('xb') as out:
                out.write(data)
                os.fchmod(out.fileno(), 0o644)
    verify()
    print('Backup kit validated. No timer or application changes.')


def hidden():
    fd = sys.stdin.fileno()
    attrs = termios.tcgetattr(fd)
    new = termios.tcgetattr(fd)
    new[3] &= ~(termios.ECHO | termios.ECHONL)
    termios.tcsetattr(fd, termios.TCSAFLUSH, new)
    try:
        check(not termios.tcgetattr(fd)[3] & termios.ECHO, 'unsafe tty')
        check(input('Hidden test (type 1234): ') == '1234', 'test failed')
        print()
        while True:
            value = input('R2 hidden ID + secret (96 hex): ')
            print()
            if re.fullmatch('[0-9a-f]{96}', value):
                return value[:32], value[32:]
            print('Invalid entry, retry. Length', len(value))
    finally:
        termios.tcsetattr(fd, termios.TCSAFLUSH, attrs)


def configure():
    verify()
    check(sys.stdin.isatty() and not CONF.exists() and not CONF.is_symlink(), 'need tty and no prior configuration')
    who = pwd.getpwnam('ayin')
    check(CONF.parent.resolve() == CONF.parent and CONF.parent.stat().st_uid == who.pw_uid,
          'unexpected env directory')
    account = input('R2 account: ')
    recipient = input('Public age recipient: ')
    check(re.fullmatch('[a-f0-9]{32}', account) and re.fullmatch('age1[a-z0-9]{58}', recipient), 'invalid public input')
    sp.run(['/usr/bin/age', '-r', recipient], input=b'check', stdout=sp.DEVNULL, check=True)
    key, secret = hidden()
    import boto3
    from botocore.config import Config
    client = boto3.client('s3', endpoint_url=f'https://{account}.r2.cloudflarestorage.com',
                          region_name='auto', aws_access_key_id=key, aws_secret_access_key=secret,
                          config=Config(signature_version='s3v4', s3={'addressing_style': 'path'}))
    try:
        client.list_objects_v2(Bucket=BUCKET, Prefix='postgresql/daily/', MaxKeys=1)
    except Exception as err:
        sys.exit('R2 access check failed ' + type(err).__name__)
    values = dict(R2_BACKUP_ACCOUNT_ID=account, R2_BACKUP_BUCKET=BUCKET,
                  R2_BACKUP_ACCESS_KEY_ID=key, R2_BACKUP_SECRET_ACCESS_KEY=secret,
                  BACKUP_AGE_RECIPIENT=recipient, BACKUP_RETENTION_DAYS='35', BACKUP_EXPIRY_ENABLED='false')
    # Write as the service user. No privileged writes beneath its home.
    os.setgroups([])
    os.setgid(who.pw_gid)
    os.setuid(who.pw_uid)
    os.umask(0o077)
    with CONF.open('x') as out:
        for name, value in values.items():
            print(name + '=' + value, file=out)
        out.flush()
        os.fsync(out.fileno())
    print('Dedicated R2 verified. Saved 0600. Expiry OFF.')


def start():
    verify()
    who = pwd.getpwnam('ayin')
    for path in (CONF, CONF.with_name('database.env')):
        info = path.lstat()
        check(stat.S_ISREG(info.st_mode) and info.st_uid == who.pw_uid and
              stat.S_IMODE(info.st_mode) in (0o400, 0o600), 'unsafe config')
    check([k for k in CONF.read_text().splitlines() if k.startswith('BACKUP_EXPIRY_ENABLED=')]
          == ['BACKUP_EXPIRY_ENABLED=false'], 'unsafe expiry')
    for suffix in ['runtime', 'status']:
        sp.run(['runuser', '-u', 'ayin', '--', 'install', '-d', '-m', '700',
                '/home/ayin/backup-' + suffix], check=True)
    for extension in ('service', 'timer'):
        name = SERVICE + '.' + extension
        data = (KIT / 'systemd' / name).read_text().replace('/home/ayin/htdocs/current/deploy/postgres/', str(KIT) + '/')
        target = UNITS / name
        check(not target.is_symlink(), 'unsafe unit path')
        if not target.exists():
            with target.open('x') as out:
                out.write(data)
                os.fchmod(out.fileno(), 0o644)
        check(target.read_text() == data, 'different unit already installed')
    sp.run(['systemctl', 'daemon-reload'], check=True)
    sp.run(['systemctl', 'start', SERVICE + '.service'], check=True)
    report = json.loads(Path('/home/ayin/backup-status/latest.json').read_text())
    check(report['status'] == 'success' and report['stage'] == 'complete', 'unverified backup')
    sp.run(['systemctl', 'enable', '--now', SERVICE + '.timer'], check=True)
    sp.run(['systemctl', 'is-active', SERVICE + '.timer'], check=True)
    print('Completed', report['completedAt'], 'after', report['durationSeconds'], 'seconds')
    print('Object', report['objectKey'])
    print('SHA256', json.loads(Path('/home/ayin/backup-status/latest-manifest.json').read_text())['sha256'])


if __name__ == '__main__':
    check(os.geteuid() == 0, 'run with sudo')
    os.chdir('/')
    os.environ.clear()
    os.environ.update(PATH='/usr/sbin:/usr/bin:/sbin:/bin', LANG='C.UTF-8')
    os.umask(0o022)
    dict(stage=stage, configure=configure, start=start)[sys.argv[1]]()
