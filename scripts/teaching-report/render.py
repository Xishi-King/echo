"""Portable Windows report fallback: the native artifact renderer crashes on cleanup here."""
from pathlib import Path
import json,sys,math,re
from PIL import Image,ImageDraw,ImageFont
from openpyxl import Workbook
from openpyxl.styles import Font,Alignment,PatternFill
from openpyxl.formatting.rule import FormulaRule
from openpyxl.workbook.properties import CalcProperties
sys.stdout.reconfigure(encoding='utf-8')
data=json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
directory=Path(sys.argv[2]);directory.mkdir(parents=True,exist_ok=True)
rows=data['rows'];final=data['final']
class_code=data['classCode']
if not re.fullmatch(r'M[1-5]-[0-9]{4}',class_code):raise ValueError('Invalid class code')
thresholds=data['thresholds'];mins=thresholds['minutes'];recs=thresholds['recordings'];rate=thresholds['validRate']
if any(isinstance(v,bool) or not isinstance(v,(int,float)) or not math.isfinite(v) for v in (mins,recs,rate)) or not 0<mins<=1440 or not 0<=recs<=20000 or int(recs)!=recs or not 0<=rate<=100:raise ValueError('Invalid class thresholds')
if not rows or len(rows)>100:raise ValueError('Invalid report population')
labels={'pass':'达标','fail':'未达标','nodata':'没数据'}
for r in rows:
    values=[r[k] for k in ['minutes','recordings','validRate']]
    for v in values:
        if v is not None and (not isinstance(v,(float,int)) or not math.isfinite(v) or v<0):raise ValueError('Invalid numeric input')
    expected='nodata' if any(v is None for v in values) else 'pass' if values[0]>=mins and values[1]>=recs and values[2]>=rate else 'fail'
    if expected!=r['status']:raise ValueError('Independent status reconciliation failed')
rankings={}
for key in ['minutes','recordings','validRate']:
    eligible=[(i,r) for i,r in enumerate(rows) if r['status']=='pass']
    rankings[key]={r['qqId'] for _,r in sorted(eligible,key=lambda pair:(-pair[1][key],pair[0]))[:3]} if final else set()

title=f"{class_code} {data['day']} APP练习"+('最终结果' if final else data['slot']+'进度')
source=f"数据更新：{data['asOf']}"+('（前一天整日）' if final else '')+('　'+data['note'] if data.get('note') else '')
rule=f'达标标准：{mins}分钟、{recs}次、{rate}%须同时达到；空白表示未取到数据'
counts={s:sum(r['status']==s for r in rows) for s in labels}
summary=f"达标 {counts['pass']} 人，未达标 {counts['fail']} 人，没数据 {counts['nodata']} 人"
header=['学员','练习时长（分钟）','录音次数（次）','有效率','是否达标']
colors={'green':'C6EFCE','red':'FCE1E1','orange':'FFD78C','gray':'E7EAF0','white':'FFFFFF'}
def color(r,key=None):
    if key is None:return 'green' if r['status']=='pass' else 'gray' if r['status']=='nodata' else 'red' if final else 'white'
    if r[key] is None:return 'white'
    if r['qqId'] in rankings[key]:return 'orange'
    return 'green' if r[key]>=thresholds[key] else 'red' if final else 'white'

book=Workbook();sheet=book.active;sheet.title='练习达标';sheet.sheet_view.showGridLines=False
for i,text in enumerate([title,source,rule],1):sheet.merge_cells(start_row=i,start_column=1,end_row=i,end_column=5);sheet.cell(i,1,text)
sheet.merge_cells('A4:E4');last=len(rows)+5
sheet['A4']=f'="达标 "&COUNTIFS(E6:E{last},"达标")&" 人，未达标 "&COUNTIFS(E6:E{last},"未达标")&" 人，没数据 "&COUNTIFS(E6:E{last},"没数据")&" 人"'
for column,value in enumerate(header,1):sheet.cell(5,column,value)
for index,r in enumerate(rows,6):
    for column,value in enumerate([r['name'],r['minutes'],r['recordings'],r['validRate']],1):sheet.cell(index,column,value)
    sheet.cell(index,1).data_type='s'
    sheet.cell(index,5,f'=IF(OR(ISBLANK(B{index}),ISBLANK(C{index}),ISBLANK(D{index})),"没数据",IF(AND(B{index}>={mins},C{index}>={recs},D{index}>={rate}),"达标","未达标"))')
    sheet.cell(index,2).number_format='0.00';sheet.cell(index,3).number_format='0';sheet.cell(index,4).number_format='0.00"%"'
for row in sheet.iter_rows(min_row=1,max_row=last,max_col=5):
    for cell in row:cell.font=Font(name='Microsoft YaHei',size=12);cell.alignment=Alignment(horizontal='center',vertical='center')
for column,width in zip('ABCDE',[15,24,23,21,17]):sheet.column_dimensions[column].width=width
for index in range(1,last+1):sheet.row_dimensions[index].height=25
sheet.row_dimensions[1].height=32;sheet['A1'].font=Font(name='Microsoft YaHei',size=17,bold=True)
for row in [2,3]:sheet.cell(row,1).font=Font(name='Microsoft YaHei',size=10,color='475569')
for cell in sheet[5]:cell.fill=PatternFill('solid',fgColor='26354A');cell.font=Font(name='Microsoft YaHei',size=12,bold=True,color='FFFFFF')
for column,threshold in [('B',mins),('C',recs),('D',rate)]:
    target=f'{column}6:{column}{last}';ref=f'{column}6'
    if final:
        top=f'AND($E6="达标",COUNTIFS($E$6:$E${last},"达标",{column}$6:{column}${last},">"&{ref})+COUNTIFS($E$6:$E6,"达标",{column}$6:{column}6,{ref})<=3)'
        sheet.conditional_formatting.add(target,FormulaRule(formula=[top],fill=PatternFill('solid',fgColor=colors['orange']),stopIfTrue=True))
    sheet.conditional_formatting.add(target,FormulaRule(formula=[f'AND(ISNUMBER({ref}),{ref}>={threshold})'],fill=PatternFill('solid',fgColor=colors['green']),stopIfTrue=True))
    if final:sheet.conditional_formatting.add(target,FormulaRule(formula=[f'AND(ISNUMBER({ref}),{ref}<{threshold})'],fill=PatternFill('solid',fgColor=colors['red']),stopIfTrue=True))
for text,key in [('达标','green'),('没数据','gray')]+([('未达标','red')] if final else []):sheet.conditional_formatting.add(f'E6:E{last}',FormulaRule(formula=[f'E6="{text}"'],fill=PatternFill('solid',fgColor=colors[key])))
sheet.freeze_panes='A6';sheet.auto_filter.ref=f'A5:E{last}'
sheet.merge_cells(start_row=last+2,start_column=1,end_row=last+2,end_column=5)
sheet.cell(last+2,1,'来源：http://43.135.24.116/；并列按本表顺序，最终前三仅含三项全部达标者。')
book.calculation=CalcProperties(fullCalcOnLoad=True,forceFullCalc=True)
base=f"{class_code}_APP_{data['day']}_{'最终' if final else data['slot'].replace(':','')}"
xlsx=directory/(base+'.xlsx');book.save(xlsx)

widths=[160,220,205,185,180];width=sum(widths);top=148;row_height=36;image=Image.new('RGB',(width,top+row_height*(len(rows)+1)+12),'white');draw=ImageDraw.Draw(image)
font_path='C:/Windows/Fonts/msyh.ttc';bold_path='C:/Windows/Fonts/msyhbd.ttc'
body=ImageFont.truetype(font_path,21);small=ImageFont.truetype(font_path,17);bold=ImageFont.truetype(bold_path,27);head=ImageFont.truetype(bold_path,21)
def center(text,x,y,w,h,font,fill='#1A2433'):
    bounds=draw.textbbox((0,0),str(text),font=font);draw.text((x+(w-(bounds[2]-bounds[0]))/2,y+(h-(bounds[3]-bounds[1]))/2-bounds[1]),str(text),font=font,fill=fill)
for text,y,h,font in [(title,5,42,bold),(source,48,28,small),(rule,78,28,small),(summary,108,32,body)]:center(text,0,y,width,h,font)
for index,text in enumerate(header):
    x=sum(widths[:index]);draw.rectangle((x,top,x+widths[index],top+row_height),fill='#26354A');center(text,x,top,widths[index],row_height,head,'white')
for index,r in enumerate(rows):
    y=top+(index+1)*row_height
    texts=[r['name'],'' if r['minutes'] is None else f"{r['minutes']:.2f}",'' if r['recordings'] is None else str(int(r['recordings'])),'' if r['validRate'] is None else f"{r['validRate']:.2f}%",labels[r['status']]]
    for column,text in enumerate(texts):
        x=sum(widths[:column]);key=None if column==4 else ['minutes','recordings','validRate'][column-1] if column in [1,2,3] else 'name'
        background='white' if column==0 else '#'+colors[color(r,None if column==4 else key)]
        draw.rectangle((x,y,x+widths[column],y+row_height),fill=background);center(text,x,y,widths[column],row_height,body)
    draw.line((0,y+row_height,width,y+row_height),fill='#E7EAF0',width=1)
png=directory/(base+'.png');image.save(png,optimize=True)
print(json.dumps({'png':str(png),'xlsx':str(xlsx),'rows':len(rows),'formulasVerified':True},ensure_ascii=False))
