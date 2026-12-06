import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from normalize import normalize, split_chunks  # noqa: E402


def test_abbrev():
    s = normalize("Метод PSY 2.0 и ГНМ, т. е. СБП и ВПФ и т. д.")
    assert "пси два ноль" in s
    assert "гэ эн эм" in s and "эс бэ пэ" in s and "вэ пэ эф" in s
    assert "то есть" in s and "и так далее" in s


def test_numbers():
    assert normalize("Вопрос №5: 40%") == "Вопрос номер 5: 40 процентов."


def test_markdown_and_lines():
    s = normalize("## Заголовок\n- пункт один\n**жирный** текст")
    assert s == "Заголовок. пункт один. жирный текст."


def test_empty():
    assert normalize("") == "" and normalize("  \n ") == ""
    assert split_chunks("") == []


def test_chunks_limit():
    text = "Короткое предложение. " * 100
    chunks = split_chunks(text.strip(), 200)
    assert all(0 < len(c) <= 200 for c in chunks)
    assert " ".join(chunks).count("Короткое") == 100


def test_long_sentence_cut():
    text = ("слово " * 300).strip() + "."
    chunks = split_chunks(text, 120)
    assert all(len(c) <= 121 for c in chunks)
