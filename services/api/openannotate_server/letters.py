"""How the letters of a file are written, when it does not say so.

Nearly all files are UTF-8 today. Old ones, and what Excel and other programs on Windows write, use
one of many code pages, in which the same byte is another letter.
"""

import re

from charset_normalizer import from_bytes

# The letters beyond a to z of the languages that Windows writes with each of these code pages.
_LATIN = {
    "cp1252": (
        "[äöüß]",  # German
        "[àâæçèéêëîïôœùûü]",  # French
        "[áéíñóúü]",  # Spanish
        "[àáâãçéêíóôú]|õ(?=e)",  # Portuguese
        "[àèéìòù]",  # Italian
        "[åæéø]",  # Danish and Norwegian
        "[åäöé]",  # Swedish and Finnish
        "[áæéíðóöúý]",  # Icelandic
    ),
    "cp1250": (
        "[ąćęłńóśźż]",  # Polish
        "[áčďéěíňóřšťúůýž]",  # Czech
        "[áäčďéíĺľňóôŕšťúýž]",  # Slovak
        "[áéíóöőúüű]",  # Hungarian
        "[ćčđšž]",  # Croatian and Slovenian
        "[âîăşţ]",  # Romanian
    ),
    "cp1254": ("[âçîöûüğış]",),  # Turkish
}
# The usual ways to write other letters. Python knows more, which short texts fit by chance.
_OTHERS = ["cp1251", "cp1253", "cp1255", "cp1256", "koi8_r"]
_OTHERS += ["cp932", "euc_jp", "gb18030", "big5", "cp949"]
_SAMPLE = 100_000  # bytes, which are enough to tell
# Python also decodes things that are no way to write letters, some of them very slowly.
_CHARSET = re.compile(
    r"(utf|iso|windows|cp|latin|koi8|gb|big5|euc|shift|mac|us-ascii|ks_c|tis)", re.IGNORECASE
)


def encoding_of(data: bytes) -> str:
    """Return the most likely encoding of a text that is not UTF-8.

    Raises:
        UnicodeError: If it is no text.
    """
    data = data[:_SAMPLE]
    # Words of other alphabets are written with these bytes alone, Latin ones have one or two.
    in_rows = sum(map(len, re.findall(rb"[\x80-\xff]{3,}", data)))
    if 2 * in_rows > len(re.findall(rb"[\x80-\xff]", data)):
        best = from_bytes(data, cp_isolation=_OTHERS).best()
        if best is None:
            raise UnicodeError("this is no text")
        return best.encoding

    def fitting(encoding: str) -> int:
        """Return how many letters are of one language. What is not inside a word may be £ or m³."""
        text = data.decode(encoding, "replace").lower()
        inside = (rf"(?<=[^\W\d_])(?:{letters})(?=[^\W\d_])" for letters in _LATIN[encoding])
        return max(len(re.findall(pattern, text)) for pattern in inside)

    return max(_LATIN, key=fitting)  # the first of equals, which is the most common one


def decoded(data: bytes, said: str | None = None) -> str:
    """Decode text: by its byte order mark, as UTF-8, as it says, or with what fits best.

    Raises:
        UnicodeError: If it is no text.
    """
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        if said and _CHARSET.match(said):
            try:
                return data.decode(said)
            except (LookupError, UnicodeDecodeError):
                pass  # it says something else than it is
        return data.decode(encoding_of(data), "replace")
