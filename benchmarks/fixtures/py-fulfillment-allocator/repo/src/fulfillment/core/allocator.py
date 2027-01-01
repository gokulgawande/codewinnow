from ..domain.models import AllocationSlot


def allocate_inventory(slots: list[AllocationSlot], requested_qty: int) -> list[AllocationSlot]:
    """Allocates inventory deterministically by priority then warehouse_id."""
    ordered = sorted(slots, key=lambda s: (s.priority, s.warehouse_id, s.sku))
    chosen: list[AllocationSlot] = []
    remaining = requested_qty
    for slot in ordered:
        if remaining <= 0:
            break
        if slot.available_qty > 0:
            chosen.append(slot)
            remaining -= slot.available_qty
    return chosen
