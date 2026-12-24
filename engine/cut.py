"""Text of any length cut into utterances: split_sentences, cut_piece and add_final_mark of liltts' speak.py
(Apache License 2.0, liltts/LICENSE and liltts/NOTICE), taken out of it because the rest of that file needs torch."""
import re

_SPACE = r"[\s﻿]"
_CAPITAL = "A-ZА-ЯІЇЄҐ"
_CLOSERS = ".!?…"
_BOUNDARY = re.compile(rf"""(?:(?<=[{_CLOSERS}])|(?<=[{_CLOSERS}]["')\]]))[ ](?=["'(\[]?[{_CAPITAL}0-9])""")
_ABBREVIATIONS = ("проф", "акад", "доц", "вул", "просп", "ім", "напр", "див", "св", "мр", "dr", "mr", "mrs", "prof",
                  "e.g", "a.m", "p.m")
_OPEN_END = re.compile(rf"(?<![\w'])(?:{'|'.join(map(re.escape, _ABBREVIATIONS))}|[{_CAPITAL}])\.$", re.IGNORECASE)


def add_final_mark(text):
    """Close a text that just stops, so its last sentence is read with a falling end."""
    core = re.sub(rf"{_SPACE}+$", "", text)
    if not core:
        return text
    tail = re.split(rf"{_SPACE}+", core)[-1]
    if any(c.isalnum() for c in tail):
        closed = tail.rstrip("\"'”’)]»")[-1:] in tuple(".!?…,;:")
    else:
        closed = any(c in tail for c in _CLOSERS) or tail in (",", ";", ":")
    return text if closed else core + "."


def split_sentences(text):
    text = re.sub(rf"{_SPACE}+", " ", text).strip(" ")
    sentences, pending = [], ""
    for piece in _BOUNDARY.split(text):
        pending = f"{pending} {piece}" if pending else piece
        if not _OPEN_END.search(pending):
            sentences.append(pending)
            pending = ""
    if pending:
        sentences.append(pending)
    return [s for s in sentences if any(c.isalnum() for c in s)]


def cut_piece(piece):
    """Smaller parts of a piece that is too long for one utterance; none when it is a single word."""
    parts = re.split(r"(?<=[,;:—])\s+", piece)
    if len(parts) > 1:
        return parts
    words = piece.split()
    if len(words) < 2:
        return []
    middle = (len(words) + 1) // 2
    return [" ".join(words[:middle]), " ".join(words[middle:])]
