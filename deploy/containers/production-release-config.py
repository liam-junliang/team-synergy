#!/usr/bin/env python3
"""Read root-owned release settings and emit validated key=value records."""

import argparse
import ipaddress
import json
import os
import re
import stat
import sys


PATH_FIELDS = (
    "runtime_root", "compose_file", "compose_env", "compose_override", "lock_file",
    "release_directory", "backup_directory", "database_password_file", "api_password_mount",
    "database_password_mount", "cli_distribution_directory", "cli_distribution_mount", "swr_docker_config",
)
PORT_FIELDS = ("api_port", "web_port", "database_port")
ID_PATTERNS = {
    "project": r"[a-z0-9][a-z0-9_-]*",
    "api_container": r"[a-zA-Z0-9][a-zA-Z0-9_.-]*",
    "web_container": r"[a-zA-Z0-9][a-zA-Z0-9_.-]*",
    "database_container": r"[a-zA-Z0-9][a-zA-Z0-9_.-]*",
    "database_volume": r"[a-zA-Z0-9][a-zA-Z0-9_.-]*",
    "database_name": r"[a-z_][a-z0-9_]{0,62}",
    "database_user": r"[a-z_][a-z0-9_]{0,62}",
    "github_repository": r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*",
}
IMAGE_COMPONENT = r"[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*"
SWR_COMPONENT = r"[a-z0-9]+(?:[._-][a-z0-9]+)*"
REGISTRY_PATTERNS = {
    "ghcr_image_prefix": rf"ghcr\.io/{IMAGE_COMPONENT}/{IMAGE_COMPONENT}",
    "swr_image_prefix": rf"swr\.[a-z0-9]+(?:-[a-z0-9]+)*\.myhuaweicloud\.com/{SWR_COMPONENT}/{SWR_COMPONENT}",
}
FIELDS = (*PATH_FIELDS, *PORT_FIELDS, *ID_PATTERNS, *REGISTRY_PATTERNS, "public_origin", "public_route_ip")
MAX_CONFIG_BYTES = 65536


def absolute_path(value):
    return (
        isinstance(value, str)
        and len(value) < 4096
        and re.fullmatch(r"(?:/[A-Za-z0-9_.-]+)+", value) is not None
        and not any(part in (".", "..") for part in value[1:].split("/"))
    )


def check_text(field, value, pattern, maximum=255):
    if not isinstance(value, str) or len(value) > maximum or not re.fullmatch(pattern, value):
        raise ValueError(f"Invalid {field}")


def public_host(origin):
    check_text("public_origin", origin, r"https://[A-Za-z0-9.-]+", maximum=261)
    host = origin.removeprefix("https://")
    if re.fullmatch(r"[0-9.]+", host):
        try:
            return str(ipaddress.IPv4Address(host))
        except ValueError:
            raise ValueError("Invalid public_origin") from None
    label = r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"
    if not all(re.fullmatch(label, part) for part in host.split(".")):
        raise ValueError("Invalid public_origin")
    return host


def validate_config(config):
    if not isinstance(config, dict) or set(config) != set(FIELDS):
        raise ValueError("Unexpected or missing production release configuration fields")
    for key in PATH_FIELDS:
        if not absolute_path(config[key]):
            raise ValueError(f"Invalid {key}; expected a canonical absolute path")
    for key in PORT_FIELDS:
        port = config[key]
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError(f"Invalid {key}; expected an integer port between 1 and 65535")
    if len({config[key] for key in PORT_FIELDS}) != len(PORT_FIELDS):
        raise ValueError("API, web and database ports must be distinct")
    for key, pattern in (*ID_PATTERNS.items(), *REGISTRY_PATTERNS.items()):
        check_text(key, config[key], pattern)
    if len({config[key] for key in ("api_container", "web_container", "database_container")}) != 3:
        raise ValueError("API, web and database container names must be distinct")
    route = config["public_route_ip"]
    check_text("public_route_ip", route, r"[0-9.]+", maximum=15)
    try:
        ipaddress.IPv4Address(route)
    except ValueError:
        raise ValueError("Invalid public_route_ip") from None
    return {**{key: config[key] for key in FIELDS}, "public_host": public_host(config["public_origin"])}


def unique_fields(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError("Duplicate field in production release configuration")
        fields[key] = value
    return fields


def read_config(path):
    if not absolute_path(path):
        raise ValueError("Expected an absolute configuration path without traversal")
    if os.name != "posix" or not hasattr(os, "O_NOFOLLOW"):
        raise ValueError("Secure production configuration loading requires a POSIX host with O_NOFOLLOW")

    directories = path[1:].split("/")
    filename = directories.pop()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open("/", flags)
    try:
        for part in (*directories, None):
            info = os.fstat(directory)
            if info.st_uid != 0 or info.st_mode & 0o022:
                raise ValueError("Every configuration directory must be root-owned and not group/world writable")
            if part is not None:
                subdirectory = os.open(part, flags, dir_fd=directory)
                os.close(directory)
                directory = subdirectory
        with os.fdopen(os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory), "rb") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o600:
                raise ValueError("Production configuration must be a root-owned regular file with mode 0600")
            content = file.read(MAX_CONFIG_BYTES + 1)
    finally:
        os.close(directory)
    if len(content) > MAX_CONFIG_BYTES:
        raise ValueError("Production release configuration exceeds 64 KiB")
    return json.loads(content.decode("utf-8"), object_pairs_hook=unique_fields)


def format_config(config):
    return "".join(f"{key}={value}\n" for key, value in validate_config(config).items())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config_file", help="absolute path to a root-owned mode 0600 deployment configuration")
    args = parser.parse_args()
    try:
        result = format_config(read_config(args.config_file))
    except (OSError, ValueError) as error:
        print(f"Production configuration rejected: {error}", file=sys.stderr)
        return 1
    sys.stdout.write(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
