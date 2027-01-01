from fulfillment.core.allocator import allocate_inventory
from fulfillment.services.labels import generate_label
from fulfillment.services.carriers import select_carrier
from fulfillment.services.customs import declare_customs
from fulfillment.services.manifests import build_manifest
from fulfillment.services.webhooks import send_webhook
from fulfillment.services.metrics import record_metric


def dispatch_route(name: str):
    routes = {
        "allocate": allocate_inventory,
        "labels": generate_label,
        "carriers": select_carrier,
        "customs": declare_customs,
        "manifests": build_manifest,
        "webhooks": send_webhook,
        "metrics": record_metric,
    }
    return routes.get(name)
