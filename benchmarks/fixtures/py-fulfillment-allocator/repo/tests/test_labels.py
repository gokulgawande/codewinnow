from fulfillment.services.labels import generate_label


def test_generate_label_smoke():
    assert generate_label("ord-1") == "label:ord-1"
