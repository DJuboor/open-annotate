"""Prints what an installation costs per month: `just cost`.

The machines come from ../terraform/sizes.json, which Terraform reads too. Prices are in
prices.json, how much is stored and downloaded in usage.json. Everything is the public on-demand
price, without taxes, free tiers of new accounts, or commitments, which save 20 to 50 percent.

How many people a size carries is an estimate from the load test, see ../../bench/README.md.
"""

import json
from pathlib import Path

HOURS = 730
SECRETS, ALARMS = 4, 7  # as many as ../terraform makes
FREE_DOWNLOADS_GB = 100  # per account and month
FARGATE_DISK_GB, FREE_FARGATE_DISK_GB = 50, 20
MODEL_SERVER_DISK_GB = 100

# How long an image with 14 boxes kept a processor busy in the load test, in milliseconds.
WEB_MS, DATABASE_MS = 25, 8
SLOWER = 3  # the processors of AWS are taken to need this many times as long as that laptop
IN_USE = 0.5  # and to be free half of the time, for exports, imports and busy minutes
SECONDS_PER_IMAGE = 20

HERE = Path(__file__).parent
SIZES = json.loads((HERE.parent / "terraform" / "sizes.json").read_text())
USAGE = json.loads((HERE / "usage.json").read_text())
PRICE_LIST = json.loads((HERE / "prices.json").read_text())
PRICE = {name: price["usd"] for name, price in PRICE_LIST["prices"].items()}


def containers(service: dict) -> float:
    """Return the monthly cost of a service at its lowest number of containers."""
    hourly = (
        service["vcpu"] * PRICE["fargate_vcpu_hour"]
        + service["memory_gb"] * PRICE["fargate_gb_hour"]
        + (FARGATE_DISK_GB - FREE_FARGATE_DISK_GB) * PRICE["fargate_disk_gb_hour"]
    )
    return service["min"] * hourly * HOURS


def costs(size: dict, usage: dict) -> dict[str, float]:
    """Return what each part of an installation on AWS costs per month."""
    database = size["database"]
    kind = "Multi-AZ" if database["multi_az"] else "Single-AZ"
    # The load balancer has one in each of two zones. Without NAT every container needs its own.
    addresses = 2 + (size["nat_gateways"] or size["web"]["min"] + size["worker"]["min"])
    return {
        "database": PRICE[f"{database['instance']}_{kind}_hour"] * HOURS
        + database["storage_gb"] * PRICE[f"database_{kind}_gb_month"],
        "web": containers(size["web"]),
        "worker": containers(size["worker"]),
        "files": usage["files_gb"] * PRICE["file_gb_month"],
        "downloads": max(usage["downloads_gb"] - FREE_DOWNLOADS_GB, 0) * PRICE["download_gb"],
        "load balancer": HOURS
        * (
            PRICE["load_balancer_hour"]
            + usage["load_balancer_units"] * PRICE["load_balancer_unit_hour"]
        ),
        "NAT gateway": size["nat_gateways"] * PRICE["nat_gateway_hour"] * HOURS
        + usage["nat_gb"] * PRICE["nat_gb"],
        "public addresses": addresses * PRICE["public_address_hour"] * HOURS,
        "logs, secrets, alarms": usage["logs_gb"] * PRICE["log_gb"]
        + SECRETS * PRICE["secret_month"]
        + ALARMS * PRICE["alarm_month"],
    }


def people(name: str) -> int:
    """Estimate how many people can label at the same time."""

    def at_once(vcpu: float, ms: float) -> float:
        return vcpu * IN_USE * 1000 / (ms * SLOWER) * SECONDS_PER_IMAGE

    usage = USAGE[name]
    if name in SIZES:
        web = SIZES[name]["web"]
        web_people = at_once(web["min"] * web["vcpu"], WEB_MS)
        found = min(web_people, at_once(usage["database_vcpu"], DATABASE_MS))
    else:
        found = at_once(usage["vcpu"], WEB_MS + DATABASE_MS)
    return int(round(found, -1 if found < 1000 else -2))


def drivers(parts: dict[str, float]) -> str:
    """Name the three largest parts with their share."""
    total = sum(parts.values())
    largest = sorted(parts, key=parts.__getitem__, reverse=True)[:3]
    return ", ".join(f"{part} {parts[part] / total:.0%}" for part in largest)


def table() -> str:
    """Return the comparison as Markdown."""
    one_server = {"server": PRICE["one_server_hour"] * HOURS}
    rows = {"one server": one_server} | {n: costs(s, USAGE[n]) for n, s in SIZES.items()}
    lines = [
        "| Size | USD per month | People at once | What drives the cost |",
        "|---|---:|---:|---|",
    ]
    for name, parts in rows.items():
        cost = sum(parts.values())
        lines.append(f"| {name} | {cost:,.0f} | about {people(name):,} | {drivers(parts)} |")

    lines += ["", f"| Part | {' | '.join(SIZES)} |", f"|---|{'---:|' * len(SIZES)}"]
    for part in rows["small"]:
        lines.append(f"| {part} | {' | '.join(f'{rows[size][part]:,.0f}' for size in SIZES)} |")

    model_server = (
        PRICE["model_server_hour"] * HOURS + MODEL_SERVER_DISK_GB * PRICE["disk_gb_month"]
    )
    days = sorted(price["published"] for price in PRICE_LIST["prices"].values())
    stored = ", ".join(
        f"{USAGE[size]['files_gb']:,} GB stored and {USAGE[size]['downloads_gb']:,} GB downloaded"
        f" ({size})"
        for size in SIZES
    )
    lines += [
        "",
        "People at once are estimated, not measured on AWS: in the load test in bench/ an image "
        f"with 14 boxes took {WEB_MS} ms of a laptop's processor for the web and {DATABASE_MS} ms "
        f"for Postgres. AWS is taken to need {SLOWER} times as long, with half of it kept free, "
        f"and people {SECONDS_PER_IMAGE} seconds per image.",
        f"The model server on a GPU adds {model_server:,.0f} while it runs all month.",
        "One server is Amazon Lightsail with 8 GB, 2 processors and 160 GB of disk, running "
        "compose.yaml, with files on its disk.",
        f"Assumed per month: {stored}. Containers count at their lowest number; autoscaling adds "
        "more under load.",
        f"Prices: {PRICE_LIST['region']}, on demand, published by AWS between {days[0]} and "
        f"{days[-1]}, read on {PRICE_LIST['read_on']} from {PRICE_LIST['source']}",
    ]
    return "\n".join(lines)


if __name__ == "__main__":
    print(table())
