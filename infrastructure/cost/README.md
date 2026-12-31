# What it costs

| Size | USD per month | People at once |
|---|---:|---:|
| One server | 43 | about 60 |
| AWS, small | 158 | about 130 |
| AWS, medium | 607 | about 530 |
| AWS, large | 2,038 | about 1,600 |

`just cost` prints this with all of its parts: machines, database, files and downloads. The first line
is one small server with everything on it, the others are what [Terraform](../terraform/README.md)
makes. A server with a graphics card for models adds 596.

- The machines come from [sizes.json](../terraform/sizes.json), the file that Terraform reads, so
  the table cannot describe something else than what is created.
- [prices.json](prices.json) holds the public prices with their source and date.
  `python3 infrastructure/cost/refresh_prices.py` reads them again and needs no account.
- [usage.json](usage.json) holds what is assumed about storage and downloads. Change it to yours.

## How many people a size carries

This is an estimate. The [load test](../../bench/README.md#load-test) measured how much time of a
processor an image takes, on a laptop and not on AWS. `cost.py` makes these assumptions:

- A processor of AWS needs three times as long as that laptop.
- Half of it stays free, for exports, imports and busy minutes.
- An image takes a person 20 seconds, has 14 boxes, and is saved twice before it is submitted.
- The one server may use
  [30 percent](https://docs.aws.amazon.com/lightsail/latest/userguide/baseline-cpu-performance.html)
  of its processors all day, and the smallest database
  [20 percent](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-credits-baseline-concepts.html).
  More is for bursts, and does not count here. `vcpu` and `database_vcpu` in usage.json hold the rest.
- The sizes count at their lowest number of containers. More are added under load.
