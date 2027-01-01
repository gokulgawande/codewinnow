from dataclasses import dataclass


@dataclass(frozen=True)
class AllocationSlot:
    warehouse_id: str
    sku: str
    priority: int
    available_qty: int
