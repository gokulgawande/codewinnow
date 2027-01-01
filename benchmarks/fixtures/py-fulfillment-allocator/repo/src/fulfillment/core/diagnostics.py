# Contains valid PEP 701 nested same-quote multiline f-string expressions and comments
# that resemble import statements and MUST NOT create graph edges, followed by a real import.
from fulfillment.core.allocator import allocate_inventory


def format_debug_banner(label: str) -> str:
    # import fulfillment.phantom_trap
    nested = f"{label.strip() or "from fulfillment.phantom_trap import trap"}"
    msg = f"{
        # comment with quote "
        nested
    }"
    doc = """
    import fulfillment.phantom_trap
    from fulfillment.phantom_trap import execute_trap
    """
    return f"{msg}:{len(doc)}:{len(allocate_inventory([], 0))}"


from fulfillment.domain.models import AllocationSlot


def make_slot(warehouse_id: str) -> AllocationSlot:
    return AllocationSlot(warehouse_id=warehouse_id, sku="default", priority=1, available_qty=1)
