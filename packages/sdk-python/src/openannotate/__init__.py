"""OpenAnnotate from Python: add data, start projects, bring in suggestions, get labels.

>>> import openannotate as oa
>>> client = oa.Client()
>>> data = client.datasets.create("Support mails")
>>> data.add([{"text": "Where is my parcel?"}, {"text": "The zipper broke."}]).created
2
>>> project = client.projects.create("Topics", dataset=data, schema="sentiment-topic")
>>> project.progress["todo"]
2
"""

from importlib.metadata import version as _version

from openannotate.client import Client
from openannotate.data import Added
from openannotate.errors import JobFailed, NotFound, NotSignedIn, OpenAnnotateError
from openannotate.labels import (
    Label,
    answer,
    box,
    cuboid,
    keypoints,
    line,
    mask,
    polygon,
    relation,
    segment,
    span,
    table,
)
from openannotate.resources import Dataset, Export, Item, Job, LabelSet, Model, Project, Task
from openannotate.schema import Attribute, Class, Option, Question, Relation, Schema
from openannotate.serve import ModelServer, serve

__version__ = _version("openannotate-sdk")

__all__ = [
    "Added",
    "Attribute",
    "Class",
    "Client",
    "Dataset",
    "Export",
    "Item",
    "Job",
    "JobFailed",
    "Label",
    "LabelSet",
    "Model",
    "ModelServer",
    "NotFound",
    "NotSignedIn",
    "OpenAnnotateError",
    "Option",
    "Project",
    "Question",
    "Relation",
    "Schema",
    "Task",
    "answer",
    "box",
    "cuboid",
    "keypoints",
    "line",
    "mask",
    "polygon",
    "relation",
    "segment",
    "serve",
    "span",
    "table",
]
