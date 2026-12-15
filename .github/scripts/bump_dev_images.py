
import json
import os
import re
from pathlib import Path

image_by_service = {
    "auth": "ghcr.io/joisyousef/ticketing-auth",
    "tickets": "ghcr.io/joisyousef/ticketing-tickets",
    "orders": "ghcr.io/joisyousef/ticketing-orders",
    "payments": "ghcr.io/joisyousef/ticketing-payments",
    "expiration": "ghcr.io/joisyousef/ticketing-expiration",
    "client": "ghcr.io/joisyousef/ticketing-client",
}

changed = json.loads(os.environ["CHANGED_SERVICES"])
tag = os.environ["IMAGE_TAG"]

path = Path(os.getenv(
    "KUSTOMIZE_FILE",
    "infra/k8s/overlays/dev/kustomization.yaml"
))

content = path.read_text()

for service in changed:
    if service not in image_by_service:
        raise SystemExit(f"Unknown service: {service}")

    image = re.escape(image_by_service[service])

    pattern = re.compile(
        rf"(?m)(^[ \t]*- name:[^\n]*\n"
        rf"[ \t]+newName:[ \t]*{image}[ \t]*\n"
        rf"[ \t]+newTag:[ \t]*)[^\n]+"
    )

    content, count = pattern.subn(
        lambda match: match.group(1) + tag,
        content
    )

    if count != 1:
        raise SystemExit(
            f"Expected exactly one mapping for {service}, found {count}"
        )

    print(f"Updated {service} to {tag}")

path.write_text(content)
