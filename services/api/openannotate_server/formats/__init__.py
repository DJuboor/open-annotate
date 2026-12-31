"""File formats for labels. Every module in this package registers the formats it defines.

A format is a writer, a reader, or both, over the plain records in base.py. Formats know nothing
about the database, so they are tested with a few records and a file. One with a reader also needs
its place in recognize.py, which tells what a file is.
"""

from importlib import import_module
from pkgutil import iter_modules

from openannotate_server.formats.base import FORMATS as FORMATS

for _module in sorted(m.name for m in iter_modules(__path__) if m.name != "base"):
    import_module(f"{__name__}.{_module}")
