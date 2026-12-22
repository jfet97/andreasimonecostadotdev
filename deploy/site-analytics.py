#!/usr/bin/env python3
"""Private page-load statistics next to the site, on the server; see deploy/analytics.md.

Install it by hand as /usr/local/sbin/site-analytics. The site image carries the files that this tool applies, so a
release changes the statistics together with the site. The tool runs as root and never updates itself.
"""
import argparse
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

BUNDLE = (
    "site-analytics.py", "analytics-settings.sql", "analytics.nginx.conf",
    "compose.analytics.yaml", "compose.analytics-site.yaml", "collector.mjs",
)
UP = ("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "75")
PIPE = subprocess.PIPE
DEVNULL = subprocess.DEVNULL
# a release that was refused, and a repair, download again: a service tries that at most this often
PAUSE = 30 * 60
# what Compose says about a container that it did not leave as it was
ACTED = re.compile(r"\b(Created|Recreated|Started|Restarted)\b")

# the database, as paths in the GoatCounter containers
DATA = "goatcounter-data"
DATABASE = f"{DATA}/db.sqlite3"
STAGED = f"{DATA}/restore-new.sqlite3"
TABLES = {"sites", "users", "api_tokens", "hit_counts", "version"}
# puts back the database that a restore replaced, unless the new one never took its place
PUT_BACK = f"""
cd {DATA}
if [ -e restore-new.sqlite3 ]; then rm -f restore-new.sqlite3*; exit 0; fi
rm -f db.sqlite3-wal db.sqlite3-shm
cp -p before-restore/db.sqlite3 restore-back.sqlite3
mv restore-back.sqlite3 db.sqlite3
for end in wal shm; do [ ! -e before-restore/db.sqlite3-$end ] || cp -p before-restore/db.sqlite3-$end .; done
"""

# the parts of a service that a release may change; everything else must be as this tool expects it
FREE = {
    "image", "command", "entrypoint", "environment", "restart", "pids_limit", "cpus", "mem_limit", "tmpfs",
    "healthcheck",
}
PINNED = re.compile(r"[^@\s]+@sha256:[0-9a-f]{64}")
# Compose resolves these while it renders, so the rendering would not show that a release read a file of the server.
# Without a backslash and a tag, YAML can't spell one of these words in another way.
HIDDEN = (b"include", b"extends", b"env_file", b"label_file", b"\\", b"!")
DOCKER_ENV = {"PATH", "HOME", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"}


class Fail(Exception):
    """A problem that one line explains."""
    status = 1


class PullFail(Fail):
    """A download failed, which says nothing about the release."""


class Rejected(Fail):
    """A release did not start and is left alone from now on, so only this run fails: monitoring can tell it apart."""
    status = 3


def read_config(path):
    values = {}
    for number, line in enumerate(Path(path).read_text().splitlines(), 1):
        line = line.strip()
        if line and not line.startswith("#"):
            name, equals, value = line.partition("=")
            if not equals or not name.strip().isidentifier():
                raise Fail(f"{path}: line {number} is not NAME=value")
            values[name.strip()] = value.strip()
    return values


def write_atomic(path, data, mode=0o600, owner=None):
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        with os.fdopen(handle, "wb") as out:
            os.fchmod(handle, mode)
            if owner is not None:
                os.fchown(handle, owner, -1)
            out.write(data)
            out.flush()
            os.fsync(handle)
        os.replace(temporary, path)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def file_digest(path):
    digest = hashlib.sha256()
    with open(path, "rb") as data:
        for chunk in iter(lambda: data.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def bundle_name(files):
    digest = hashlib.sha256()
    for name in sorted(files):
        digest.update(f"{name}\0{len(files[name])}\0".encode() + files[name])
    return digest.hexdigest()[:16]


def read_bundle(stream):
    """The files of the bundle from the tar stream of "docker cp", when it holds exactly those."""
    files = {}
    try:
        with tarfile.open(fileobj=stream, mode="r|") as archive:
            for member in archive:
                if member.isdir() and member.name.rstrip("/") == "site-analytics":
                    continue
                folder, _, name = member.name.partition("/")
                expected = folder == "site-analytics" and name in BUNDLE and name not in files
                if not expected or not member.isfile() or member.size > 1 << 20:
                    raise Fail(f"the release holds an unexpected statistics file: {member.name!r}")
                files[name] = archive.extractfile(member).read()
    except tarfile.TarError:
        raise Fail("cannot read the statistics files of the release") from None
    missing = sorted(set(BUNDLE) - set(files))
    if missing:
        raise Fail(f"the release lacks statistics files: {', '.join(missing)}")
    return files


def check_database(path):
    try:
        uri = Path(path).absolute().as_uri() + "?immutable=1"
        with contextlib.closing(sqlite3.connect(uri, uri=True)) as database:
            healthy = database.execute("pragma integrity_check").fetchall() == [("ok",)]
            tables = {name for (name,) in database.execute("select name from sqlite_master where type = 'table'")}
    except sqlite3.Error:
        healthy, tables = False, set()
    if not healthy or not TABLES <= tables:
        raise Fail(f"{path} is not a healthy GoatCounter database")


def bare(mount):
    """A rendered mount without the parts that say nothing."""
    return {key: value for key, value in mount.items() if value not in ({}, {"create_host_path": False})}


def compose_source(path):
    source = path.read_bytes()
    if not source.isascii() or any(word in source for word in HIDDEN):
        raise Fail(f"{path.name} of the release may not use include, extends, env_file, label_file, \\ or !")
    return source


class Server:
    def __init__(self, config):
        values = read_config(config)
        for name in ("SITE_DIR", "SITE_IMAGE"):
            if not values.get(name):
                raise Fail(f"{config}: {name} is required")
        # every value also goes to Docker, so that host overlays and DOCKER_CONFIG work from any shell
        self.env = {**os.environ, **values}
        self.site_dir = Path(values["SITE_DIR"])
        self.image = values["SITE_IMAGE"]
        self.site_files = [name.strip() for name in (values.get("SITE_COMPOSE_FILES") or "compose.yaml").split(",")]
        self.site_project = values.get("SITE_PROJECT") or "personal-site"
        self.project = values.get("ANALYTICS_PROJECT") or "personal-analytics"
        self.home = Path(values.get("ANALYTICS_STATE_DIR") or "/var/lib/site-analytics").absolute()
        self.bundles = self.home / "bundles"
        self.token = Path(values.get("ANALYTICS_TOKEN_FILE") or self.home / "collector-token").absolute()
        self.volumes = self.env.get("ANALYTICS_VOLUMES") or "personal-site-analytics"
        self.port = self.env.get("ANALYTICS_PORT") or "8085"
        # a folder in memory that the service gives; a run by hand has none, and then nothing waits
        self.notes = Path(os.environ["RUNTIME_DIRECTORY"]) if os.environ.get("RUNTIME_DIRECTORY") else None
        self.image_update = values.get("IMAGE_UPDATE") or "/usr/local/sbin/image-update"

    # state

    @contextlib.contextmanager
    def lock(self):
        if not self.home.is_dir():
            self.home.mkdir(parents=True, exist_ok=True)
            self.home.chmod(0o700)
        with open(self.home / "lock", "a") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            yield

    def load(self):
        try:
            return json.loads((self.home / "state.json").read_text())
        except FileNotFoundError:
            return {"current": None, "previous": None, "rejected": None, "held": None}

    def save(self, state):
        path = self.home / "state.json"
        data = (json.dumps(state, indent=2) + "\n").encode()
        if not path.is_file() or path.read_bytes() != data:
            write_atomic(path, data)

    def database_image(self):
        """The GoatCounter image that ran the database last, also while no release with statistics is current."""
        path = self.home / "goatcounter-image"
        return path.read_text().strip() if path.is_file() else None

    def remember_database(self, image):
        if image and image != self.database_image():
            write_atomic(self.home / "goatcounter-image", f"{image}\n".encode())

    def stats_release(self):
        release = self.load()["current"]
        if not release or not release["bundle"]:
            raise Fail("the statistics are not running yet: run update first")
        return release

    # Docker

    def docker(self, *args, env=None, check=True, what=None, quiet=False, **options):
        if quiet:
            options.update(stdout=DEVNULL, stderr=PIPE, text=True)
        result = subprocess.run(["docker", *args], env=self.env if env is None else env, **options)
        if quiet and (result.returncode or ACTED.search(result.stderr)):
            sys.stderr.write(result.stderr)
        if check and result.returncode:
            reason = result.stderr.strip().rpartition("\n")[2].strip() if quiet else ""
            raise Fail(f"{what or 'docker ' + args[0]} failed" + (f": {reason}" if reason else ""))
        return result

    def text(self, *args):
        return self.docker(*args, stdout=PIPE, text=True).stdout.strip()

    def tag_of(self, image):
        return f"{self.project}-release:{image.rpartition(':')[2][:16]}"

    def tag(self, image):
        self.docker("tag", image, self.tag_of(image))

    def have_image(self, image):
        return not self.docker("image", "inspect", image, check=False, stdout=DEVNULL, stderr=DEVNULL).returncode

    def fetch_image(self, image):
        if not self.have_image(image):
            self.pull(image)

    def pull(self, image):
        if self.docker("pull", "--quiet", image, check=False, stdout=DEVNULL).returncode:
            raise PullFail(f"docker pull of {image} failed")

    def environment(self, release):
        """The environment of the Compose calls for a release, or for the host's own files when there is none."""
        env = {**self.env, "ANALYTICS_TOKEN_FILE": str(self.token)}
        env.pop("ANALYTICS_GOATCOUNTER_IMAGE", None)
        if release:
            env["SITE_IMAGE"] = self.tag_of(release["image"])
            if release["bundle"]:
                folder = self.bundles / release["bundle"]
                env["ANALYTICS_NGINX_CONF"] = str(folder / "analytics.nginx.conf")
                env["ANALYTICS_COLLECTOR"] = str(folder / "collector.mjs")
            if release["goatcounter"]:
                env["ANALYTICS_GOATCOUNTER_IMAGE"] = release["goatcounter"]
        return env

    def site(self, release, *args, **options):
        files = list(self.site_files)
        if release and release["bundle"]:
            files.append(str(self.bundles / release["bundle"] / "compose.analytics-site.yaml"))
        flags = [part for name in files for part in ("-f", name)]
        return self.docker(
            "compose", "-p", self.site_project, *flags, *args, env=self.environment(release), cwd=self.site_dir,
            what=f"docker compose {args[0]} of the site", **options)

    def stats_command(self, release):
        return [
            "compose", "--env-file", os.devnull, "-p", self.project,
            "-f", str(self.bundles / release["bundle"] / "compose.analytics.yaml"),
        ]

    def stats_environment(self, release):
        return {key: value for key, value in self.environment(release).items()
                if key in DOCKER_ENV or key.startswith("ANALYTICS_")}

    def stats(self, release, *args, **options):
        return self.docker(
            *self.stats_command(release), *args, env=self.stats_environment(release),
            what=f"docker compose {args[0]} of the statistics", **options)

    def goatcounter(self, release, program, *args, **options):
        """Runs a program in a one-off GoatCounter container, which sees the data."""
        return self.stats(
            release, "run", "--rm", "--no-deps", "-T", "--entrypoint", program, "goatcounter", *args, **options)

    def shell(self, release, script, **options):
        return self.goatcounter(release, "sh", "-ec", script, **options)

    def query(self, release, sql, database=None):
        """The rows of a query. The output stays here, because it can hold a token."""
        where = [f"-db=sqlite+{database}"] if database else []
        result = self.goatcounter(
            release, "goatcounter", "db", "query", "-format=json", *where, sql,
            check=False, stdout=PIPE, stderr=PIPE, text=True)
        rows = re.search(r"^(\[.*|null\s*$)", result.stdout, re.MULTILINE | re.DOTALL)
        try:
            if result.returncode or not rows:
                raise ValueError
            return json.loads(rows.group(1)) or []
        except ValueError:
            raise Fail("a GoatCounter query failed") from None

    # the release

    def extract(self, image):
        """Copies the bundle out of the release without running it, and returns the name of its folder."""
        name = f"{self.project}-extract"
        # a killed run may have left it behind
        self.docker("rm", "--force", name, check=False, stdout=DEVNULL, stderr=DEVNULL)
        self.docker("create", "--name", name, "--network", "none", image, stdout=DEVNULL)
        try:
            command = ["docker", "cp", f"{name}:/usr/share/site-analytics", "-"]
            with subprocess.Popen(command, env=self.env, stdout=PIPE) as copy:
                files = read_bundle(copy.stdout)
        finally:
            self.docker("rm", "--force", name, stdout=DEVNULL)
        folder = self.bundles / bundle_name(files)
        folder.mkdir(parents=True, exist_ok=True)
        self.bundles.chmod(0o755)
        folder.chmod(0o755)
        for file, data in files.items():
            target = folder / file
            if not target.is_file() or target.read_bytes() != data:
                write_atomic(target, data, 0o644)
        if files["site-analytics.py"] != Path(__file__).read_bytes():
            print("site-analytics: the release has a different version of this tool; install it by hand if wanted")
        return folder.name

    def intact(self, bundle):
        try:
            return bundle_name({name: (self.bundles / bundle / name).read_bytes() for name in BUNDLE}) == bundle
        except OSError:
            return False

    def check_site(self, release):
        """The release may add its two mounts to the website, and nothing else."""
        folder = self.bundles / release["bundle"]
        source = compose_source(folder / "compose.analytics-site.yaml")
        # the host overlays still get their own variables; the release fragment only needs these two
        remaining = re.sub(rb"\$\{(?:ANALYTICS_NGINX_CONF|ANALYTICS_VOLUMES)(?::[?\-][^{}$]*)?\}", b"", source)
        if b"$" in remaining:
            raise Fail("the site file of the release may only use its analytics mount variables")
        renderings = []
        for variant in ({**release, "bundle": None}, release):
            output = self.site(variant, "config", "--format", "json", stdout=PIPE, text=True).stdout
            renderings.append(json.loads(output))
        own, full = renderings
        configuration = folder / "analytics.nginx.conf"
        mounts = [
            {"type": "bind", "source": str(configuration), "target": "/etc/nginx/conf.d/analytics.conf",
             "read_only": True},
            {"type": "volume", "source": "analytics-spool", "target": "/var/spool/analytics"},
        ]
        website = full["services"].get("website", {})
        targets = {mount["target"] for mount in mounts}
        added = [bare(mount) for mount in website.get("volumes", []) if mount["target"] in targets]
        spool = full.get("volumes", {}).pop("analytics-spool", None)
        if added != mounts or spool != {"name": f"{self.volumes}-spool", "external": True}:
            raise Fail("the site file of the release does not add the expected mounts")
        website["volumes"] = [mount for mount in website["volumes"] if mount["target"] not in targets]
        # leave no empty list behind where the host's own files have none
        if not website["volumes"] and "volumes" not in own["services"]["website"]:
            del website["volumes"]
        if not full["volumes"] and "volumes" not in own:
            del full["volumes"]
        if full != own:
            raise Fail("the site file of the release changes more than the two mounts")

    def expected(self, folder):
        """The analytics project as this version of the tool accepts it: services, then everything else."""
        confined = {"read_only": True, "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"]}
        services = {
            "goatcounter": {
                **confined,
                "user": "1000:1000",
                "networks": {"ingest": None, "owner": None},
                "volumes": [{"type": "volume", "source": "data", "target": "/home/goatcounter/goatcounter-data"}],
                "ports": [{"mode": "ingress", "host_ip": "127.0.0.1", "target": 8080, "published": self.port,
                           "protocol": "tcp"}],
            },
            "collector": {
                **confined,
                "user": "10002:101",
                "networks": {"ingest": None},
                "volumes": [
                    {"type": "bind", "source": str(folder / "collector.mjs"), "target": "/app/collector.mjs",
                     "read_only": True},
                    {"type": "volume", "source": "spool", "target": "/var/spool/analytics"},
                ],
                "secrets": [{"source": "analytics_token", "target": "/run/secrets/analytics_token"}],
            },
        }
        masquerade = {"com.docker.network.bridge.enable_ip_masquerade": "false"}
        spool = {"type": "tmpfs", "device": "tmpfs", "o": "size=8m,uid=101,gid=101,mode=0770,nosuid,nodev,noexec"}
        rest = {
            "name": self.project,
            "networks": {
                "ingest": {"name": f"{self.project}_ingest", "internal": True},
                "owner": {"name": f"{self.project}_owner", "driver_opts": masquerade},
            },
            "volumes": {
                "data": {"name": f"{self.volumes}-data"},
                "spool": {"name": f"{self.volumes}-spool", "driver": "local", "driver_opts": spool},
            },
            "secrets": {"analytics_token": {"name": f"{self.project}_analytics_token", "file": str(self.token)}},
        }
        return services, rest

    def check_stats(self, release):
        """The analytics file comes from the release and root's Docker applies it: allow only what is known."""
        folder = self.bundles / release["bundle"]
        compose_source(folder / "compose.analytics.yaml")
        output = self.stats(release, "config", "--format", "json", stdout=PIPE, text=True).stdout
        config = json.loads(output)
        services, rest = self.expected(folder)
        found = config.get("services", {})
        if set(found) != set(services):
            raise Fail("compose.analytics.yaml of the release must have the services goatcounter and collector only")
        for name, service in found.items():
            fixed = {key: value for key, value in service.items() if key not in FREE}
            logging = fixed.pop("logging", {})
            if "volumes" in fixed:
                fixed["volumes"] = [bare(mount) for mount in fixed["volumes"]]
            if "secrets" in fixed:
                fixed["secrets"] = [{"target": "/run/secrets/analytics_token", **item} for item in fixed["secrets"]]
            wanted = services[name]
            different = sorted(key for key in {*fixed, *wanted} if fixed.get(key) != wanted.get(key))
            if logging.get("driver") != "local" or set(logging) - {"driver", "options"}:
                different.append("logging")
            if not PINNED.fullmatch(service.get("image", "")):
                different.append("image without digest")
            if different:
                raise Fail(f"the release changes what this tool does not allow in {name}: {', '.join(different)}")
        others = {key: value for key, value in config.items() if key != "services" and not key.startswith("x-")}
        for network in others.get("networks", {}).values():
            if network.get("ipam") == {}:
                del network["ipam"]
        different = sorted(key for key in {*others, *rest} if others.get(key) != rest.get(key))
        if different:
            raise Fail(f"the release changes what this tool does not allow in: {', '.join(different)}")
        return config

    def confined(self, image, source, target, program, *args):
        """Runs a program of a release image on one of its files, with no network and no rights."""
        self.docker(
            "run", "--rm", "--pull", "never", "--network", "none", "--read-only", "--tmpfs", "/tmp",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
            "--mount", f"type=bind,source={source},target={target},readonly",
            "--entrypoint", program, image, *args, what=f"the check of {source.name}")

    def validate(self, image, bundle):
        """Checks a release before anything restarts, and returns the GoatCounter image that its files name."""
        release = {"image": image, "bundle": bundle, "goatcounter": None}
        self.check_site(release)
        services = self.check_stats(release)["services"]
        for service in services.values():
            self.fetch_image(service["image"])
        folder = self.bundles / bundle
        nginx = "/etc/nginx/conf.d/analytics.conf"
        self.confined(image, folder / "analytics.nginx.conf", nginx, "nginx", "-t", "-q")
        node = services["collector"]["image"]
        script = "/app/collector.mjs"
        self.confined(node, folder / "collector.mjs", script, "node", "--check", script)
        return services["goatcounter"]["image"]

    def compare(self, release, image, database):
        """Why this GoatCounter image can't serve the database as it is, or None."""
        candidate = {**release, "goatcounter": image}
        result = self.goatcounter(
            candidate, "goatcounter", "db", "migrate", "list", f"-db=sqlite+{database}",
            check=False, stdout=PIPE, text=True)
        known = re.findall(r"^(pending: )?(\d{4}-\d\d-\d\d-[\w-]+)$", result.stdout, re.MULTILINE)
        try:
            newest = self.query(candidate, "select max(name) as name from version", database)[0]["name"]
        except (Fail, IndexError, KeyError):
            newest = None
        if result.returncode or not known or not newest:
            return "the migration check failed"
        # an older binary does not notice by itself that the database is newer
        if newest > max(name for _, name in known):
            return "the database is newer"
        return "a migration is pending" if any(pending for pending, _ in known) else None

    def check_migrations(self, release, running, candidate):
        """Compares a candidate image with a copy of the data that the running image made."""
        copy = f"{DATA}/check-{secrets.token_hex(8)}.sqlite3"
        live = {**release, "goatcounter": running}
        self.fetch_image(running)
        script = f"rm -f {DATA}/check-*; goatcounter db query -format=exec \"vacuum into '{copy}'\" >&2"
        self.shell(live, script)
        try:
            return self.compare(release, candidate, copy)
        finally:
            self.shell(live, f"rm -f {copy}*")

    def gate(self, state, release, wanted):
        """Which GoatCounter image runs with a new release, and which one waits."""
        running = (state["current"] or {}).get("goatcounter") or self.database_image()
        if wanted == running:
            return running, None
        held = state["held"]
        if not held or held["image"] != wanted:
            if not running:
                raise Fail("cannot tell which GoatCounter made the database")
            reason = self.check_migrations(release, running, wanted)
            if not reason:
                return wanted, None
            held = {"image": wanted, "reason": reason}
        advice = "it can't be used" if held["reason"] == "the database is newer" else (
            "to upgrade, run: site-analytics upgrade-goatcounter")
        print(f"site-analytics: {wanted} waits because {held['reason']}; {advice}")
        return running, held

    # applying

    def up_stats(self, release, *services, quiet=False):
        if not self.token.is_file():
            raise Fail(f"{self.token} is missing")
        self.check_stats(release)
        self.stats(release, *UP, *services, quiet=quiet)

    def up_site(self, release, quiet=False):
        if release["bundle"]:
            self.check_site(release)
        self.site(release, *UP, "website", quiet=quiet)

    def stop_stats(self):
        # by label, so that this works without any Compose file
        running = self.text("ps", "-q", "--filter", f"label=com.docker.compose.project={self.project}")
        if running:
            self.docker("stop", *running.split(), stdout=DEVNULL)

    def put(self, release, quiet=False):
        """Applies a release that ran before, as far as that goes, and returns what failed."""
        if release and release["bundle"]:
            steps = [lambda: self.up_stats(release, quiet=quiet), lambda: self.up_site(release, quiet=quiet)]
        elif release:
            steps = [lambda: self.up_site(release, quiet=quiet), self.stop_stats]
        else:
            steps = [self.stop_stats]
        failed = []
        for step in steps:
            try:
                step()
            except (Fail, OSError) as error:
                failed.append(str(error))
        return failed

    def running_site(self):
        """The release of the website container from before the first opt-in."""
        found = self.site(None, "ps", "--all", "--quiet", "website", stdout=PIPE, text=True).stdout.split()
        if not found:
            return None
        image = self.text("inspect", "--format", "{{.Image}}", found[0])
        self.tag(image)
        return {"image": image, "bundle": None, "goatcounter": None}

    def switch(self, state, release, held):
        old = state["current"]
        broken = False
        try:
            # the statistics first: the spool is in memory and must always have a container that uses it
            try:
                self.up_stats(release)
            except Fail as error:
                same = ("bundle", "goatcounter")
                if not old or any(old[key] != release[key] for key in same):
                    raise
                # a broken dashboard must not hold back articles
                print(f"site-analytics: {error}; updating the site anyway", file=sys.stderr)
                broken = True
            self.up_site(release)
        except (Fail, OSError) as error:
            failed = self.put(old)
            state["rejected"] = release["image"]
            self.save(state)
            back = f"going back failed too: {failed[0]}" if failed else "went back to the last good release"
            raise Rejected(f"{error}; {back}; update --retry tries the release again") from None
        if old != release:
            state["previous"] = old
        state.update(current=release, held=held)
        self.save(state)
        self.remember_database(release["goatcounter"])
        self.prune(state)
        if broken:
            raise Fail("the site is up to date, but the statistics did not start")

    def prune(self, state):
        used = [release for release in (state["current"], state["previous"]) if release]
        for folder in self.bundles.iterdir():
            if folder.name not in {release["bundle"] for release in used}:
                shutil.rmtree(folder)
        keep = {self.tag_of(release["image"]) for release in used}
        repository = f"{self.project}-release"
        for name in self.text("image", "ls", "--format", "{{.Repository}}:{{.Tag}}", repository).split():
            if name not in keep:
                self.docker("image", "rm", name, check=False, stdout=DEVNULL, stderr=DEVNULL)

    # commands

    def published(self):
        """The digest that the registry has for the release now. Asking writes nothing, a pull always does."""
        try:
            # the tool gives up earlier by itself
            found = subprocess.run(
                [sys.executable, self.image_update, "digest", self.image],
                env=self.env, stdout=PIPE, stderr=PIPE, text=True, timeout=45)
        except subprocess.TimeoutExpired:
            raise Fail(f"no answer about {self.image}") from None
        digest = found.stdout.strip()
        if found.returncode or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            raise Fail(found.stderr.strip().rpartition("\n")[2] or f"no digest for {self.image}")
        return digest

    def is_published(self, image, digest):
        """Whether an image of this server is the one that the registry has under a digest."""
        # not by its ID, which is another digest in Docker's classic image store
        found = image and self.docker(
            "image", "inspect", "--format", "{{json .RepoDigests}}", image,
            check=False, stdout=PIPE, stderr=DEVNULL, text=True)
        if not found or found.returncode:
            return False
        return digest in {name.rpartition("@")[2] for name in json.loads(found.stdout) or []}

    def service_images(self, release):
        return [service["image"] for service in self.check_stats(release)["services"].values()]

    def is_complete(self, release):
        """Whether everything of a release is still here, so that it can start without a download."""
        if not release["bundle"] or not self.intact(release["bundle"]):
            return False
        return all(map(self.have_image, [self.tag_of(release["image"]), *self.service_images(release)]))

    def note(self, name):
        """What a service wrote down less than PAUSE seconds ago."""
        try:
            note = json.loads((self.notes / name).read_text()) if self.notes else None
        except (FileNotFoundError, ValueError):
            return None
        # this clock ignores corrections of the time, and starts again with the files of /run
        return note if note and time.monotonic() - note["at"] < PAUSE else None

    def write_note(self, name, **values):
        if self.notes:
            (self.notes / name).write_text(json.dumps({"at": time.monotonic(), **values}))

    def keep(self, release):
        """Starts what does not run, without a word when there is nothing to do."""
        failed = self.put(release, quiet=True)
        if failed and not self.note("repair"):
            # a pull that was cut off, for example by a power loss, can leave a damaged image
            print(f"site-analytics: {failed[0]}; downloading the images again")
            self.write_note("repair")
            for image in (self.image, *self.service_images(release)):
                self.pull(image)
            self.tag(release["image"])
            failed = self.put(release)
        if failed:
            raise Fail("; ".join(failed))

    def leave(self, state, *problems):
        """Runs on with the current release, without a download."""
        failed = self.put(state["current"], quiet=True) if state["current"] else []
        if problems or failed:
            raise Fail("; ".join([*problems, *failed]))

    def leave_rejected(self, state):
        print("site-analytics: the published release was rejected before; update --retry tries it again")
        self.leave(state)

    def pull_release(self):
        self.pull(self.image)
        return self.text("image", "inspect", "--format", "{{.Id}}", self.image)

    def setup(self, email):
        if not sys.stdin.isatty():
            raise Fail("setup asks for a password, so run it on a terminal")
        image = self.pull_release()
        bundle = self.extract(image)
        release = {"image": image, "bundle": bundle, "goatcounter": self.validate(image, bundle)}
        # present while the database may be half made, so that the next setup can start over
        unfinished = self.home / "setup-unfinished"
        found = self.shell(release, f"[ ! -e {DATABASE} ] || echo found", stdout=PIPE, text=True).stdout.strip()
        if found and not unfinished.exists():
            raise Fail("already set up: the data volume has a database")

        def remove():
            self.token.unlink(missing_ok=True)
            self.shell(release, f"rm -f {DATABASE}*")

        unfinished.touch()
        try:
            remove()
            # with a terminal, so that GoatCounter itself asks for the password without showing it
            self.stats(
                release, "run", "--rm", "--no-deps", "--entrypoint", "goatcounter", "goatcounter",
                "db", "create", "site", "-createdb", "-vhost=analytics.internal", f"-user.email={email}")
            settings = (self.bundles / bundle / "analytics-settings.sql").read_text()
            self.goatcounter(release, "goatcounter", "db", "query", "-format=exec", settings)
            self.new_token(release)
            self.remember_database(release["goatcounter"])
        except BaseException:
            remove()
            unfinished.unlink()
            raise
        unfinished.unlink()
        print("site-analytics: set up; the next update starts it")

    def prepare(self, state, image):
        """Checks a release that was pulled, and says what to run and which GoatCounter waits."""
        bundle = self.extract(image)
        wanted = self.validate(image, bundle)
        release = {"image": image, "bundle": bundle, "goatcounter": None}
        release["goatcounter"], held = self.gate(state, release, wanted)
        self.fetch_image(release["goatcounter"])
        # once more with the image that will run: a file can render differently when it is set
        self.check_stats(release)
        return release, held

    def update(self, retry):
        if (self.home / "setup-unfinished").exists():
            raise Fail("setup did not finish: run it again")
        state = self.load()
        digest = None
        if retry:
            state["rejected"] = None
        else:
            try:
                digest = self.published()
            except Fail as error:
                return self.leave(state, str(error))
            if self.is_published(state["rejected"], digest):
                return self.leave_rejected(state)
            current = state["current"]
            # nearly every run ends here
            if current and self.is_published(current["image"], digest) and self.is_complete(current):
                return self.keep(current)
            refused = self.note("refused")
            if refused and refused["digest"] == digest:
                return self.leave(state, f"{refused['reason']}; the same release gets another try every half hour")
        image = self.pull_release()
        # the server no longer had the rejected release, or it came back since the question
        if image == state["rejected"]:
            return self.leave_rejected(state)
        if not self.token.is_file():
            raise Fail(f"{self.token} is missing: run setup first")
        try:
            release, held = self.prepare(state, image)
        except PullFail:
            raise
        except Fail as error:
            if digest and self.is_published(image, digest):
                self.write_note("refused", digest=digest, reason=str(error))
            raise
        self.tag(image)
        if not state["current"]:
            # recorded before the switch, so that a killed run still knows what to go back to
            state["current"] = self.running_site()
            self.save(state)
        self.switch(state, release, held)

    def rollback(self):
        state = self.load()
        target, left = state["previous"], state["current"]
        if not target:
            raise Fail("there is nothing older to go back to")
        images = [target["image"]]
        held = None
        if target["bundle"]:
            if not self.intact(target["bundle"]):
                raise Fail("the files of the previous release are not complete any more")
            images += [service["image"] for service in self.check_stats(target)["services"].values()]
            if state["held"]:
                wanted = self.check_stats({**target, "goatcounter": None})["services"]["goatcounter"]["image"]
                if wanted == state["held"]["image"] and wanted != target["goatcounter"]:
                    held = state["held"]
        for image in images:
            if not self.have_image(image):
                raise Fail(f"{image} is not on this server any more")
        self.tag(target["image"])
        failed = self.put(target)
        if failed:
            self.put(left)
            raise Fail(f"could not go back ({failed[0]}); kept the current release")
        state.update(current=target, previous=None, rejected=left["image"], held=held)
        self.save(state)
        self.remember_database(target["goatcounter"])
        print("site-analytics: went back to the previous release; the next new release is applied as usual")

    def new_token(self, release):
        """Replaces the collector's token in an order that keeps a valid one at every moment."""
        made = self.goatcounter(
            release, "goatcounter", "db", "create", "apitoken", "-user=1", "-name=collector", "-perm=count",
            check=False, stdout=PIPE, stderr=PIPE)
        if made.returncode:
            raise Fail("GoatCounter could not make a token")
        rows = self.query(
            release, "select api_token_id as id, token from api_tokens where name = 'collector' "
            "order by api_token_id desc limit 1")
        token = str(rows[0].get("token")) if len(rows) == 1 else ""
        if not re.fullmatch(r"[A-Za-z0-9]{20,}", token):
            raise Fail("GoatCounter did not return one token")
        # the collector's user reads the file, nobody else
        write_atomic(self.token, token.encode(), 0o400, 10002 if os.geteuid() == 0 else None)
        if self.stats(release, "ps", "--quiet", "collector", stdout=PIPE).stdout.strip():
            self.up_stats(release, "--no-deps", "--force-recreate", "collector")
        older = f"delete from api_tokens where name = 'collector' and api_token_id <> {int(rows[0]['id'])}"
        self.goatcounter(release, "goatcounter", "db", "query", "-format=exec", older)

    def backup(self, release, target):
        target = Path(target).absolute()
        if target.exists() or target.is_symlink():
            raise Fail(f"{target} exists, and a backup never overwrites")
        handle, temporary = tempfile.mkstemp(dir=target.parent, prefix=".backup-")
        try:
            copy = f"{DATA}/backup-{secrets.token_hex(8)}.sqlite3"
            script = (
                f"rm -f {DATA}/backup-*; trap 'rm -f {copy}' EXIT; "
                f"goatcounter db query -format=exec \"vacuum into '{copy}'\" >&2; cat {copy}")
            self.shell(release, script, stdout=handle)
            os.fsync(handle)
            check_database(temporary)
            os.replace(temporary, target)
        finally:
            os.close(handle)
            with contextlib.suppress(FileNotFoundError):
                os.unlink(temporary)

    def stage(self, release, source):
        """Copies a database of the server into the data volume, next to the one in use."""
        with open(source, "rb") as data:
            script = f"rm -f {STAGED}*; cat > {STAGED}; sha256sum {STAGED}"
            copied = self.shell(release, script, stdin=data, stdout=PIPE, text=True).stdout
        if copied.split()[:1] != [file_digest(source)]:
            raise Fail(f"copying {source} into the data volume failed")

    def swap(self, release, keep=False):
        """Puts the staged database in place. There is a database under its name at every moment."""
        self.goatcounter(
            release, "goatcounter", "db", "query", "-format=exec", "pragma wal_checkpoint(truncate)", check=False)
        script = f"cd {DATA}; "
        if keep:
            # emptied first, so that the files of two databases never mix
            script += (
                "rm -rf before-restore; mkdir before-restore; "
                'for file in db.sqlite3*; do [ ! -e "$file" ] || cp -p "$file" before-restore/; done; ')
        script += "rm -f db.sqlite3-wal db.sqlite3-shm restore-new.sqlite3-*; mv restore-new.sqlite3 db.sqlite3"
        self.shell(release, script)

    def restore(self, source):
        source = Path(source).absolute()
        check_database(source)
        release = self.stats_release()
        self.stage(release, source)
        reason = self.compare(release, release["goatcounter"], STAGED)
        if reason:
            self.shell(release, f"rm -f {STAGED}*")
            raise Fail(f"{source} does not fit the running GoatCounter: {reason}")
        (self.home / "restore-unfinished").touch()
        self.stats(release, "stop", "goatcounter")
        self.swap(release, keep=True)
        self.finish_restore()
        print("site-analytics: restored; the replaced database is in before-restore/ in the data volume")

    def finish_restore(self):
        marker = self.home / "restore-unfinished"
        release = self.stats_release()
        try:
            self.up_stats(release, "goatcounter")
        except Fail:
            # once it has started, a later failure is no reason to undo the restore
            if marker.read_text():
                raise
            self.stats(release, "stop", "goatcounter")
            self.shell(release, PUT_BACK)
            marker.unlink()
            self.up_stats(release, "goatcounter")
            raise Fail("GoatCounter did not start with the restored database; the one from before is back") from None
        marker.write_text("started\n")
        self.shell(release, f"rm -f {STAGED}*")
        # the restored database can hold an old token
        self.new_token(release)
        marker.unlink()

    def upgrade(self):
        held = self.load()["held"]
        if not held:
            print("site-analytics: no GoatCounter upgrade waits")
            return
        release = self.stats_release()
        self.check_stats({**release, "goatcounter": held["image"]})
        self.fetch_image(held["image"])
        if self.check_migrations(release, release["goatcounter"], held["image"]) == "the database is newer":
            raise Fail(f"the database is newer than {held['image']}")
        backups = self.home / "backups"
        backups.mkdir(mode=0o700, exist_ok=True)
        backup = backups / f"before-{datetime.datetime.now(datetime.timezone.utc):%Y%m%dT%H%M%SZ}.sqlite3"
        self.backup(release, backup)
        job = json.dumps({"image": held["image"], "backup": str(backup)})
        write_atomic(self.home / "upgrade-unfinished", job.encode())
        self.finish_upgrade()

    def finish_upgrade(self):
        marker = self.home / "upgrade-unfinished"
        job = json.loads(marker.read_text())
        state = self.load()
        release = self.stats_release()
        new = {**release, "goatcounter": job["image"]}
        self.stats(release, "stop", "goatcounter")
        try:
            self.goatcounter(new, "goatcounter", "db", "migrate", "all")
            self.up_stats(new, "goatcounter")
        except Fail:
            self.stats(release, "stop", "goatcounter")
            self.stage(release, job["backup"])
            self.swap(release)
            # the database is whole again, whether or not the old GoatCounter starts now
            marker.unlink()
            self.up_stats(release, "goatcounter")
            raise Fail("the upgrade failed; the database from before it and the old GoatCounter are back") from None
        state["current"] = new
        if state["previous"] and state["previous"]["bundle"]:
            state["previous"]["goatcounter"] = job["image"]
        state["held"] = None
        self.save(state)
        self.remember_database(job["image"])
        marker.unlink()
        print(f"site-analytics: GoatCounter runs {job['image']}; the backup from before is {job['backup']}")

    def recover(self):
        """Finishes what a killed run left half done."""
        if (self.home / "upgrade-unfinished").exists():
            self.finish_upgrade()
        if (self.home / "restore-unfinished").exists():
            self.finish_restore()

    def compose(self, args):
        release = self.stats_release()
        self.check_stats(release)
        os.execvpe("docker", ["docker", *self.stats_command(release), *args], self.stats_environment(release))


class Parser(argparse.ArgumentParser):
    def error(self, message):
        sys.exit(f"{self.prog}: {message}")


def main():
    parser = Parser(prog="site-analytics", description="Private page-load statistics next to the site.")
    parser.add_argument("--config", default="/etc/site-analytics.conf", help="default: %(default)s")
    commands = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")
    commands.add_parser("setup", help="make the database, once").add_argument("email")
    update = commands.add_parser("update", help="apply the published release")
    update.add_argument("--retry", action="store_true", help="try a rejected release again")
    commands.add_parser("rollback", help="go back to the previous release")
    commands.add_parser("new-token", help="replace the collector's token")
    commands.add_parser("backup", help="copy the database into a new file").add_argument("file")
    commands.add_parser("restore", help="replace the database with a backup").add_argument("file")
    commands.add_parser("upgrade-goatcounter", help="run the waiting database migration")
    passed = commands.add_parser("compose", help="docker compose of the statistics")
    passed.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args()

    server = Server(args.config)
    if args.command == "compose":
        server.compose(args.args)
    with server.lock():
        if args.command != "setup":
            server.recover()
        if args.command == "setup":
            server.setup(args.email)
        elif args.command == "update":
            server.update(args.retry)
        elif args.command == "rollback":
            server.rollback()
        elif args.command == "new-token":
            server.new_token(server.stats_release())
            print("site-analytics: the collector has a new token")
        elif args.command == "backup":
            server.backup(server.stats_release(), args.file)
        elif args.command == "restore":
            server.restore(args.file)
        else:
            server.upgrade()


if __name__ == "__main__":
    # what Docker writes goes to the same place, so keep the order
    sys.stdout.reconfigure(line_buffering=True)
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        known = isinstance(error, (Fail, OSError))
        detail = str(error) if known else f"unexpected {type(error).__name__}: {error}"
        if isinstance(error, KeyboardInterrupt):
            detail = "interrupted"
        print("site-analytics: " + " ".join(detail.split()), file=sys.stderr)
        sys.exit(getattr(error, "status", 1))
