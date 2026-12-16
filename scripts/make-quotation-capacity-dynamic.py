"""Replace hard-coded quotation capacities with a Docxtemplater field.

This intentionally patches only paragraphs that describe system capacity and
leaves all existing Word formatting, images, relationships and table geometry
untouched.
"""

from __future__ import annotations

import html
import os
import re
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TEMPLATE_DIR = ROOT / "resources" / "document-templates"
TEMPLATES = {
    "quotation.docx": 5,
    "quotation_high.docx": 5,
}
CAPACITY_CONTEXTS = (
    "SUBJECT: OFFER ON YOUR REQUIREMENT FOR",
    "Inverter capacity",
    "Commercial Aspects for",
    "Project price for Design",
    "Total Project cost for",
)
PARAGRAPH_RE = re.compile(r"<w:p(?:\s[^>]*)?>.*?</w:p>", re.DOTALL)
TEXT_RE = re.compile(r"(<w:t(?:\s[^>]*)?>)(.*?)(</w:t>)", re.DOTALL)
CAPACITY_RE = re.compile(r"(?:1\.1|3)(?=\s*[Kk][Ww])")
PLACEHOLDER = "{approved_capacity}"


def patch_paragraph(paragraph_xml: str) -> tuple[str, int]:
    text_matches = list(TEXT_RE.finditer(paragraph_xml))
    texts = [html.unescape(match.group(2)) for match in text_matches]
    visible_text = "".join(texts)
    if not any(context in visible_text for context in CAPACITY_CONTEXTS):
        return paragraph_xml, 0

    capacity_matches = list(CAPACITY_RE.finditer(visible_text))
    if not capacity_matches:
        if PLACEHOLDER in visible_text:
            return paragraph_xml, 0
        raise RuntimeError(f"Capacity text was not found in expected paragraph: {visible_text[:180]}")

    replacements: list[tuple[int, int, str]] = []
    offsets = []
    offset = 0
    for value in texts:
        offsets.append((offset, offset + len(value)))
        offset += len(value)

    for capacity_match in capacity_matches:
        start, end = capacity_match.span()
        containing = [
            index for index, (node_start, node_end) in enumerate(offsets)
            if node_start <= start and end <= node_end
        ]
        if len(containing) != 1:
            raise RuntimeError(f"Capacity value spans multiple Word runs: {visible_text[:180]}")
        node_index = containing[0]
        node_start, _ = offsets[node_index]
        node_match = text_matches[node_index]
        node_text = texts[node_index]
        local_start, local_end = start - node_start, end - node_start
        new_text = node_text[:local_start] + PLACEHOLDER + node_text[local_end:]
        replacement_xml = node_match.group(1) + html.escape(new_text) + node_match.group(3)
        replacements.append((node_match.start(), node_match.end(), replacement_xml))

    patched = paragraph_xml
    for start, end, replacement in reversed(replacements):
        patched = patched[:start] + replacement + patched[end:]
    return patched, len(replacements)


def patch_template(path: Path, expected_replacements: int) -> None:
    with zipfile.ZipFile(path, "r") as source:
        document_xml = source.read("word/document.xml").decode("utf-8")
        entries = [(item, source.read(item.filename)) for item in source.infolist()]

    total = 0

    def replace_paragraph(match: re.Match[str]) -> str:
        nonlocal total
        patched, count = patch_paragraph(match.group(0))
        total += count
        return patched

    patched_xml = PARAGRAPH_RE.sub(replace_paragraph, document_xml)
    if total == 0 and patched_xml.count(PLACEHOLDER) >= expected_replacements:
        return
    if total != expected_replacements:
        raise RuntimeError(
            f"{path.name}: expected {expected_replacements} capacity replacements, found {total}"
        )

    fd, temp_name = tempfile.mkstemp(prefix=f"{path.stem}-", suffix=".docx", dir=path.parent)
    os.close(fd)
    try:
        with zipfile.ZipFile(temp_name, "w") as target:
            for item, content in entries:
                if item.filename == "word/document.xml":
                    content = patched_xml.encode("utf-8")
                target.writestr(item, content)
        os.replace(temp_name, path)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


if __name__ == "__main__":
    for template_name, expected in TEMPLATES.items():
        patch_template(TEMPLATE_DIR / template_name, expected)
        print(f"Updated {template_name}: approved capacity is dynamic")
