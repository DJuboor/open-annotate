"""Files that do not say how their letters are written."""

import pytest

from openannotate_server.letters import decoded, encoding_of

WESTERN = {
    "German": "Größer ist es nicht, aber völlig durchnässt",
    "French": "Le café était délicieux, à très bientôt",
    "Spanish": "El niño llegó mañana, ¿cuándo volverá?",
    "Swedish": "Vi åkte till sjön på lördag",
    "Danish": "Vi spiste smørrebrød på færgen",
    "Portuguese": "As pensões são boas, a ligação é difícil",
    "English": "It costs £5,000 and moves 5 m³ at 25°C",
}


@pytest.mark.parametrize("language", WESTERN)
def test_western_texts_are_read_right_however_short(language: str):
    """Given a sentence that Windows wrote, or only a word of it, no letter changes."""
    text = WESTERN[language]
    assert decoded(text.encode("cp1252")) == text
    for word in text.split():
        assert decoded(word.encode("cp1252")) == word


@pytest.mark.parametrize(
    ("text", "encoding"),
    [
        ("Paczka przyszła za późno, a pudełko było całkiem mokre", "cp1250"),
        ("Balík přišel pozdě a krabice byla úplně mokrá", "cp1250"),
        ("A csomag túl későn érkezett, és a doboz teljesen átázott", "cp1250"),
        ("Kargo çok geç geldi ve kutu tamamen ıslanmıştı", "cp1254"),  # noqa: RUF001
        ("Посылка пришла слишком поздно, и коробка была совсем мокрой", "cp1251"),
        ("Το δέμα έφτασε πολύ αργά και το κουτί ήταν βρεγμένο", "cp1253"),  # noqa: RUF001
        ("これは日本語の文章です。文字コードを正しく判定できるでしょうか。", "cp932"),
        ("包裹来得太晚。这个价格我本来期待更大的东西。", "gb18030"),
        ("택배가 너무 늦게 도착했고 상자는 완전히 젖어 있었습니다", "cp949"),
    ],
)
def test_other_letters_are_told_by_the_language(text: str, encoding: str):
    """Given a sentence in another code page, it is read with that one."""
    assert encoding_of(text.encode(encoding)) == encoding
    assert decoded(text.encode(encoding)) == text


def test_what_a_file_says_comes_first():
    """Given a name for the encoding, it counts when the text can be read with it."""
    assert decoded("Größe".encode("utf-16")) == "Größe"
    assert decoded("Größe".encode("utf-8-sig")) == "Größe"
    assert decoded("да".encode("koi8-r"), "koi8-r") == "да"
    assert decoded("Größe".encode("cp1252"), "utf-8") == "Größe"
    with pytest.raises(UnicodeError):
        decoded(bytes(range(128, 256)) * 9)
