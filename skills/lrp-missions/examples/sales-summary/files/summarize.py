import csv
from decimal import Decimal
import json
from pathlib import Path

groups = {}
with Path("package/sales.csv").open(encoding="utf-8", newline="") as stream:
    for row in csv.DictReader(stream):
        category = row["category"]
        count, total = groups.get(category, (0, Decimal("0.00")))
        groups[category] = (count + 1, total + Decimal(row["amount_eur"]))

with Path("output/sales-summary.csv").open("w", encoding="utf-8", newline="") as stream:
    writer = csv.writer(stream)
    writer.writerow(["category", "orders", "total_eur"])
    for category, (count, total) in sorted(groups.items()):
        writer.writerow([category, count, format(total, ".2f")])

summary = {"orders": sum(count for count, _ in groups.values()),
           "total_eur": format(sum(total for _, total in groups.values()), ".2f")}
Path("result.json").write_text(json.dumps(summary), encoding="utf-8")
