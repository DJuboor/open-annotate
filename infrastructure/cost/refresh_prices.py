"""Writes prices.json from the public AWS price list, which needs no account.

    python3 infrastructure/cost/refresh_prices.py

The price list of EC2 has 300 MB, so it is read as a stream and takes a few minutes.
"""

import csv
import io
import json
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from urllib.request import urlopen

SOURCE = "https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws"
REGION = "us-east-1"
SIZES = Path(__file__).parents[1] / "terraform" / "sizes.json"
MODEL_SERVER = "g6.xlarge"  # the default of model_server_instance in terraform/variables.tf


def _wanted() -> dict[str, tuple[str, dict[str, str]]]:
    """Return the offer and the columns that identify each price. "" matches an empty column."""
    wanted = {
        "fargate_vcpu_hour": ("AmazonECS", {"usageType": "USE1-Fargate-ARM-vCPU-Hours:perCPU"}),
        "fargate_gb_hour": ("AmazonECS", {"usageType": "USE1-Fargate-ARM-GB-Hours"}),
        "fargate_disk_gb_hour": (
            "AmazonECS",
            {"usageType": "USE1-Fargate-EphemeralStorage-GB-Hours"},
        ),
        "load_balancer_hour": (
            "AWSELB",
            {"usageType": "LoadBalancerUsage", "operation": "LoadBalancing:Application"},
        ),
        "load_balancer_unit_hour": (
            "AWSELB",
            {"usageType": "LCUUsage", "operation": "LoadBalancing:Application"},
        ),
        "public_address_hour": ("AmazonVPC", {"usageType": "USE1-PublicIPv4:InUseAddress"}),
        "secret_month": ("AWSSecretsManager", {"usageType": "USE1-AWSSecretsManager-Secrets"}),
        "file_gb_month": (
            "AmazonS3",
            {"usageType": "TimedStorage-ByteHrs", "StartingRange": "0"},
        ),
        "download_gb": (
            "AWSDataTransfer",
            {"usageType": "DataTransfer-Out-Bytes", "StartingRange": "0"},
        ),
        "log_gb": ("AmazonCloudWatch", {"usageType": "DataProcessing-Bytes"}),
        "alarm_month": ("AmazonCloudWatch", {"usageType": "CW:AlarmMonitorUsage"}),
        "nat_gateway_hour": (
            "AmazonEC2",
            {"usageType": "NatGateway-Hours", "operation": "NatGateway"},
        ),
        "nat_gb": ("AmazonEC2", {"usageType": "NatGateway-Bytes", "operation": "NatGateway"}),
        "disk_gb_month": ("AmazonEC2", {"usageType": "EBS:VolumeUsage.gp3"}),
        "model_server_hour": (
            "AmazonEC2",
            {"usageType": f"BoxUsage:{MODEL_SERVER}", "operation": "RunInstances"},
        ),
        "one_server_hour": (
            "AmazonLightsail",
            {"usageType": "USE1-BundleUsage:8GB", "operation": "Bundle:8GB"},
        ),
    }
    for size in json.loads(SIZES.read_text()).values():
        database = size["database"]
        deployment = "Multi-AZ" if database["multi_az"] else "Single-AZ"
        shared = {"Database Engine": "PostgreSQL", "Deployment Option": deployment}
        wanted[f"{database['instance']}_{deployment}_hour"] = (
            "AmazonRDS",
            {"Instance Type": database["instance"], "Product Family": "Database Instance"} | shared,
        )
        wanted[f"database_{deployment}_gb_month"] = (
            "AmazonRDS",
            {"Volume Type": "General Purpose-GP3", "Product Family": "Database Storage"} | shared,
        )
    return wanted


def _rows(offer: str) -> Iterator[dict[str, str]]:
    """Read the on-demand prices of an AWS service, with the day they were published."""
    with urlopen(f"{SOURCE}/{offer}/current/{REGION}/index.csv") as response:  # noqa: S310
        lines = csv.reader(io.TextIOWrapper(response, encoding="utf-8", newline=""))
        published = ""
        for line in lines:
            if line[0] == "Publication Date":
                published = line[1][:10]
            if line[0] == "SKU":
                header = line
                break
        for line in lines:
            row = dict(zip(header, line, strict=True))
            if row["TermType"] == "OnDemand":
                yield row | {"published": published}


def main() -> None:
    """Find every wanted price and write them down with their source and date."""
    wanted, prices = _wanted(), {}
    for offer in sorted({offer for offer, _ in wanted.values()}):
        names = [name for name, (where, _) in wanted.items() if where == offer]
        print(f"{offer}: {', '.join(names)}", flush=True)
        for row in _rows(offer):
            for name in names:
                if all(row.get(column) == value for column, value in wanted[name][1].items()):
                    found = {
                        "usd": float(row["PricePerUnit"]),
                        "unit": row["Unit"],
                        "description": row["PriceDescription"],
                        "offer": offer,
                        "published": row["published"],
                    }
                    if name in prices and prices[name]["usd"] != found["usd"]:
                        raise SystemExit(f"{name} is ambiguous: {prices[name]} and {found}")
                    prices[name] = found
    if missing := wanted.keys() - prices.keys():
        raise SystemExit(f"Not in the price list any more: {', '.join(sorted(missing))}")
    document = {
        "source": f"{SOURCE}/<offer>/current/{REGION}/index.csv",
        "read_on": datetime.now(UTC).date().isoformat(),
        "region": REGION,
        "prices": dict(sorted(prices.items())),
    }
    path = Path(__file__).with_name("prices.json")
    path.write_text(json.dumps(document, indent=2) + "\n")
    print(f"Wrote {len(prices)} prices to {path}")


if __name__ == "__main__":
    main()
