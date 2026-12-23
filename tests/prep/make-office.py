# Writes minimal but well-formed Office Open XML test files (no third-party library): budget.xlsx and deck.pptx,
# plus an unreadable notes.numbers. Usage: python3 make-office.py <out-dir>
import sys, zipfile, os
out = sys.argv[1]; os.makedirs(out, exist_ok=True)
CT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">{}</Types>'
with zipfile.ZipFile(os.path.join(out, 'budget.xlsx'), 'w') as z:
    z.writestr('[Content_Types].xml', CT.format('<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'))
    z.writestr('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Budget 2027" sheetId="1"/><sheet name="Risks" sheetId="2"/></sheets></workbook>')
    z.writestr('xl/sharedStrings.xml', '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Item</t></si><si><t>Cost</t></si><si><r><t>Integration </t></r><r><t>one-off fee</t></r></si><si><t>QA days in the plan</t></si><si><t>Vendor lock-in &amp; exit cost</t></si></sst>')
    z.writestr('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12000</v></c></row><row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>3</v></c></row></sheetData></worksheet>')
    z.writestr('xl/worksheets/sheet2.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>4</v></c><c r="B1" t="inlineStr"><is><t>medium, review in March</t></is></c></row></sheetData></worksheet>')
with zipfile.ZipFile(os.path.join(out, 'deck.pptx'), 'w') as z:
    z.writestr('[Content_Types].xml', CT.format(''))
    for i, paras in enumerate([['Quarterly review', 'Pipeline owner: the platform team'], ['Roadmap', 'Export fix ships before QA starts', 'Demo planned for December']], 1):
        body = ''.join(f'<a:p><a:r><a:t>{p}</a:t></a:r></a:p>' for p in paras)
        z.writestr(f'ppt/slides/slide{i}.xml', f'<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>{body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
with zipfile.ZipFile(os.path.join(out, 'notes.numbers'), 'w') as z: z.writestr('Index/Document.iwa', b'\x00')
print('ok')
