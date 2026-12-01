"""Class insight matrix renderer.

Reads a sparse student x day x task matrix and writes phone-readable PNG pages.
It never invents cells: a day without a task has no column, and a student
without a booking has no cell. APP states are independently recomputed from the
thresholds so a wrong status cannot slip into an image.
"""
import json
import pathlib
import re
import sys

sys.stdout.reconfigure(encoding='utf-8')

from PIL import Image, ImageDraw, ImageFont

WIDTH = 1200
NAME_WIDTH = 180
MAX_COLUMNS = 7
MAX_STUDENTS = 20
ROW_HEIGHT = 44
HEAD_HEIGHT = 62
BODY = 24
SMALL = 20
METRIC_ORDER = ['app', 'daily', 'chain', 'text_attendance', 'show_attendance']
METRIC_SHORT = {
    'app': 'APP',
    'daily': '日精进',
    'chain': '接龙',
    'text_attendance': '文本考核',
    'show_attendance': '秀考核',
}
COLORS = {
    'completed': ('#e3f4e5', '#1c6b2f'),
    'incomplete': ('#fde7e7', '#a02020'),
    'pending_review': ('#fff3d6', '#8a5a00'),
    'unregistered': ('#eceff4', '#4a5568'),
    'no_data': ('#f4f4f4', '#6b6b6b'),
    'pending_update': ('#e8ecfd', '#2c3f8c'),
    'source_error': ('#f0e6f6', '#6b2d8f'),
}
LEGEND = '已完成/达标=绿  未完成/未达标=红  待核对=黄  未登记=灰  无数据=灰白  待更新=蓝  来源异常=紫  —=当天该生无此任务'


def font(size, bold=False):
    path = 'C:/Windows/Fonts/msyhbd.ttc' if bold else 'C:/Windows/Fonts/msyh.ttc'
    try:
        return ImageFont.truetype(path, size)
    except OSError:
        return ImageFont.load_default()


def chunks(items, size):
    return [items[i:i + size] for i in range(0, len(items), size)]


def main():
    source = pathlib.Path(sys.argv[1])
    directory = pathlib.Path(sys.argv[2]).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    data = json.loads(source.read_text(encoding='utf-8'))
    if data.get('schemaVersion') != 1:
        raise ValueError('学情图片输入版本不受支持')
    class_code = str(data['classCode'])
    if not re.fullmatch(r'M[1-5]-\d{4}', class_code):
        raise ValueError('班级编号不正确')
    students = data['students']
    columns = data['columns']
    cells = data['cells']
    thresholds = data['thresholds']
    if not students or len(students) > 200:
        raise ValueError('学生人数为空或超过200上限')
    if len(columns) > 400 or len(cells) > 20000:
        raise ValueError('学情矩阵超过安全上限，未静默截断')
    student_ids = [str(s['qqId']) for s in students]
    if len(set(student_ids)) != len(student_ids):
        raise ValueError('学生存在重复')
    column_keys = [str(c['key']) for c in columns]
    if len(set(column_keys)) != len(column_keys):
        raise ValueError('任务列存在重复')
    column_by_key = {str(c['key']): c for c in columns}
    lookup = {}
    for cell in cells:
        key = (str(cell['studentQqId']), str(cell['columnKey']))
        if key[0] not in student_ids or key[1] not in column_by_key:
            raise ValueError('单元格引用了不存在的学生或任务列')
        if key in lookup:
            raise ValueError('单元格重复')
        if cell['state'] not in COLORS:
            raise ValueError('单元格状态不受支持')
        lookup[key] = cell
    # Independent APP reconciliation, same idea as render.py.
    for (qq, column_key), cell in lookup.items():
        column = column_by_key[column_key]
        if column['metric'] != 'app':
            continue
        # 历史最终快照保留原判定标准；旧输入没有列级标准时兼容全局标准。
        column_thresholds = column.get('thresholds') or thresholds
        metrics = cell.get('metrics') or {}
        values = [metrics.get('minutes'), metrics.get('recordings'), metrics.get('validRate')]
        if cell['state'] in ('completed', 'incomplete'):
            if any(v is None for v in values):
                raise ValueError('APP达标判定缺少指标')
            expected = 'completed' if (
                values[0] >= column_thresholds['minutes']
                and values[1] >= column_thresholds['recordings']
                and values[2] >= column_thresholds['validRate']
            ) else 'incomplete'
            if expected != cell['state']:
                raise ValueError('APP达标状态独立复算不一致')
        elif cell['state'] == 'no_data' and any(v is not None for v in values):
            raise ValueError('无数据单元格不应带指标数值')

    body = font(BODY)
    small = font(SMALL)
    title_font = font(30, True)
    head_font = font(22, True)
    pages = []
    sizes = []
    notes = list(data.get('sourceNotes') or [])[:3]
    # Columns stay in day order so one page reads like a real weekly sheet
    # instead of scattering the same day across several metric pages.
    ordered = sorted(
        columns,
        key=lambda c: (str(c.get('day', '')), METRIC_ORDER.index(c['metric']), str(c['title'])),
    )
    plans = []
    for column_chunk in chunks(ordered, MAX_COLUMNS):
        for student_chunk in chunks(students, MAX_STUDENTS):
            plans.append((column_chunk, student_chunk))
    if not plans:
        raise ValueError('没有任何实际任务列，不生成空图片')
    for index, (page_columns, page_students) in enumerate(plans, start=1):
        cell_width = max(96, (WIDTH - NAME_WIDTH - 40) // len(page_columns))
        width = NAME_WIDTH + cell_width * len(page_columns) + 40
        top = 210
        height = top + HEAD_HEIGHT + ROW_HEIGHT * len(page_students) + 60 + 34 * len(notes)
        image = Image.new('RGB', (width, height), 'white')
        draw = ImageDraw.Draw(image)
        draw.text((24, 20), f"{class_code}班 班级执行总表", fill='#111111', font=title_font)
        span_from = min(str(c.get('day', '')) for c in page_columns)
        span_to = max(str(c.get('day', '')) for c in page_columns)
        draw.text(
            (24, 66),
            f"{data['range']['from']} 至 {data['range']['to']}｜本页 {span_from} 至 {span_to}｜第{index}/{len(plans)}页",
            fill='#444444', font=small,
        )
        draw.text((24, 98), LEGEND, fill='#555555', font=small)
        draw.text((24, 130), '说明：待更新、来源异常、待核对均不计入未完成；未登记不计缺勤。', fill='#555555', font=small)
        y = top
        draw.rectangle([20, y, width - 20, y + HEAD_HEIGHT], fill='#f0f2f5')
        draw.text((30, y + 18), '学生', fill='#111111', font=head_font)
        for position, column in enumerate(page_columns):
            x = NAME_WIDTH + 20 + position * cell_width
            day = str(column.get('day', ''))[5:]
            label = METRIC_SHORT[column['metric']] + ('二过' if column.get('attempt') == 2 else '')
            draw.text((x + 8, y + 6), day, fill='#111111', font=small)
            draw.text((x + 8, y + 32), label, fill='#111111', font=head_font)
        for row, student in enumerate(page_students):
            y = top + HEAD_HEIGHT + ROW_HEIGHT * row
            if row % 2:
                draw.rectangle([20, y, width - 20, y + ROW_HEIGHT], fill='#fafafa')
            name = str(student['name'])
            while draw.textlength(name, font=body) > NAME_WIDTH - 24 and len(name) > 2:
                name = name[:-2] + '…'
            draw.text((30, y + 7), name, fill='#111111', font=body)
            for position, column in enumerate(page_columns):
                x = NAME_WIDTH + 20 + position * cell_width
                cell = lookup.get((str(student['qqId']), str(column['key'])))
                if cell is None:
                    draw.text((x + 8, y + 7), '—', fill='#9a9a9a', font=body)
                    continue
                background, foreground = COLORS[cell['state']]
                draw.rectangle([x + 2, y + 3, x + cell_width - 4, y + ROW_HEIGHT - 4], fill=background)
                draw.text((x + 8, y + 7), str(cell['label']), fill=foreground, font=body)
        note_y = top + HEAD_HEIGHT + ROW_HEIGHT * len(page_students) + 16
        for note in notes:
            draw.text((24, note_y), '来源说明：' + str(note)[:70], fill='#6b2d8f', font=small)
            note_y += 34
        target = directory / f'insights-{index:02d}.png'
        image.save(target)
        pages.append(str(target))
        sizes.append({'width': width, 'height': height})
    print(json.dumps({
        'pages': pages,
        'rows': len(students),
        'columns': len(columns),
        'cells': len(cells),
        'cellsVerified': True,
        'pageSizes': sizes,
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()
