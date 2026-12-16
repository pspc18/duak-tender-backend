"""Replace the Solar PV Module Qty cell with a Docxtemplater field."""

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
    "quotation.docx": "quotation_dynamic.docx",
    "quotation_high.docx": "quotation_high_dynamic.docx",
}
ROW_RE = re.compile(r"<w:tr(?:\s[^>]*)?>.*?</w:tr>", re.DOTALL)
CELL_RE = re.compile(r"<w:tc(?:\s[^>]*)?>.*?</w:tc>", re.DOTALL)
TEXT_RE = re.compile(r"(<w:t(?:\s[^>]*)?>)(.*?)(</w:t>)", re.DOTALL)
PLACEHOLDER = "{pv_quantity}"


def visible_text(xml: str) -> str:
    return "".join(html.unescape(match.group(2)) for match in TEXT_RE.finditer(xml))


def patch_quantity_cell(cell_xml: str) -> str:
    matches = list(TEXT_RE.finditer(cell_xml))
    if not matches:
        raise RuntimeError("Solar PV Module quantity cell has no text node")
    patched = cell_xml
    for index, match in reversed(list(enumerate(matches))):
        replacement = PLACEHOLDER if index == 0 else ""
        node = match.group(1) + html.escape(replacement) + match.group(3)
        patched = patched[:match.start()] + node + patched[match.end():]
    return patched


def patch_template(source_path: Path, output_path: Path) -> None:
    with zipfile.ZipFile(source_path, "r") as source:
        document_xml = source.read("word/document.xml").decode("utf-8")
        entries = [(item, source.read(item.filename)) for item in source.infolist()]

    changed = 0

    def patch_row(match: re.Match[str]) -> str:
        nonlocal changed
        row_xml = match.group(0)
        if "Solar PV Module" not in visible_text(row_xml):
            return row_xml

        cells = list(CELL_RE.finditer(row_xml))
        module_cell_index = next(
            (index for index, cell in enumerate(cells) if "Solar PV Module" in visible_text(cell.group(0))),
            -1,
        )
        quantity_cell_index = module_cell_index + 3
        if module_cell_index < 0 or quantity_cell_index >= len(cells):
            raise RuntimeError(f"{source_path.name}: Solar PV Module quantity cell could not be located")

        quantity_cell = cells[quantity_cell_index]
        if PLACEHOLDER in visible_text(quantity_cell.group(0)):
            return row_xml
        patched_cell = patch_quantity_cell(quantity_cell.group(0))
        changed += 1
        return row_xml[:quantity_cell.start()] + patched_cell + row_xml[quantity_cell.end():]

    patched_xml = ROW_RE.sub(patch_row, document_xml)
    if changed == 0 and PLACEHOLDER in patched_xml:
        print(f"Unchanged {output_path.name}: quantity is already dynamic")
        return
    if changed != 1:
        raise RuntimeError(f"{source_path.name}: expected one Solar PV quantity replacement, found {changed}")

    fd, temp_name = tempfile.mkstemp(prefix=f"{output_path.stem}-", suffix=".docx", dir=output_path.parent)
    os.close(fd)
    try:
        with zipfile.ZipFile(temp_name, "w") as target:
            for item, content in entries:
                if item.filename == "word/document.xml":
                    content = patched_xml.encode("utf-8")
                target.writestr(item, content)
        os.replace(temp_name, output_path)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)
    print(f"Created {output_path.name}: Solar PV Module quantity is dynamic")


if __name__ == "__main__":
    for source_name, output_name in TEMPLATES.items():
        patch_template(TEMPLATE_DIR / source_name, TEMPLATE_DIR / output_name)
