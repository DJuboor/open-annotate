"""The OpenAPI document, from which the web app and the SDK get their types."""

from openannotate_server.app import create_app
from openannotate_server.labels import Kind


def test_the_document_describes_labels_and_errors():
    """Given the generated document, it holds every label payload and the real error shape."""
    document = create_app().openapi()
    schemas = document["components"]["schemas"]
    names = {n.lower() for n in schemas}
    assert {k.value for k in Kind} <= names and {"track", "chatcontent"} <= names
    submit = document["paths"]["/api/v1/tasks/{task_id}/submit"]["post"]["responses"]
    for status in ("422", "4XX"):
        body = submit[status]["content"]["application/json"]["schema"]
        assert body == {"$ref": "#/components/schemas/ErrorBody"}
