from fulfillment.core.allocator import allocate_inventory
from fulfillment.domain.models import AllocationSlot


def test_allocate_inventory_deterministic_tie_break():
    slots = [
        AllocationSlot(warehouse_id="wh-west", sku="sku-1", priority=1, available_qty=5),
        AllocationSlot(warehouse_id="wh-east", sku="sku-1", priority=1, available_qty=5),
    ]
    result = allocate_inventory(slots, requested_qty=4)
    assert [s.warehouse_id for s in result] == ["wh-east"]
