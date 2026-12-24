bl_info = {
    "name": "QC/QL Model Tools (QCM1/MD3)",
    "author": "qlive",
    "version": (1, 0, 0),
    "blender": (3, 6, 0),
    "location": "File > Import/Export",
    "description": "Import/export Quake Champions QCM1 and import Quake MD3 models",
    "category": "Import-Export",
}

import bpy, struct, json, os, math
from bpy_extras.io_utils import ImportHelper, ExportHelper
from bpy.props import StringProperty

def read_qcm1(path):
    b = open(path,'rb').read()
    if b[:4] != b'QCM1': raise ValueError('Not QCM1')
    meta_len, index_count, vertex_count = struct.unpack_from('<III', b, 4)
    meta = json.loads(b[16:16+meta_len].decode('utf-8'))
    off = 16+meta_len
    raw_pos = struct.unpack_from('<'+'h'*(vertex_count*3), b, off); off += vertex_count*6
    raw_uv  = struct.unpack_from('<'+'h'*(vertex_count*2), b, off); off += vertex_count*4
    indices = struct.unpack_from('<'+'I'*index_count, b, off)
    scale = float(meta.get('scale', 1/512))
    pos = [(raw_pos[i*3]*scale, raw_pos[i*3+1]*scale, raw_pos[i*3+2]*scale) for i in range(vertex_count)]
    uv  = [(raw_uv[i*2]/32767.0, 1.0 - raw_uv[i*2+1]/32767.0) for i in range(vertex_count)]
    subs = meta.get('submeshes') or [{"vOff":0,"vCount":vertex_count,"iOff":0,"iCount":index_count,"texture":meta.get('name','mat')}]
    return meta, pos, uv, list(indices), subs

def import_qcm1(context, path):
    meta,pos,uv,indices,subs = read_qcm1(path)
    name = meta.get('name', os.path.splitext(os.path.basename(path))[0])
    mesh = bpy.data.meshes.new(name)
    faces = []
    for sm in subs:
        ioff, icount = sm.get('iOff',0), sm.get('iCount',0)
        for i in range(ioff, ioff+icount, 3):
            a,b,c = indices[i], indices[i+1], indices[i+2]
            if a < len(pos) and b < len(pos) and c < len(pos):
                faces.append((a,b,c))
    mesh.from_pydata(pos, [], faces)
    mesh.update()
    if not mesh.uv_layers:
        mesh.uv_layers.new(name='UVMap')
    uv_layer = mesh.uv_layers.active.data
    # assign UVs by loop vertex
    for poly in mesh.polygons:
        for li, vi in zip(poly.loop_indices, poly.vertices):
            if vi < len(uv): uv_layer[li].uv = uv[vi]
    obj = bpy.data.objects.new(name, mesh)
    context.collection.objects.link(obj)
    # materials per submesh (basic)
    mat_index = 0
    for sm in subs:
        mat_name = (sm.get('texture') or sm.get('material') or name)[:63]
        mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(mat_name)
        if mat.name not in obj.data.materials: obj.data.materials.append(mat)
    context.view_layer.objects.active = obj
    obj.select_set(True)
    return obj

def export_qcm1(context, path):
    obj = context.active_object
    if not obj or obj.type != 'MESH': raise ValueError('Select a mesh object')
    mesh = obj.to_mesh()
    mesh.calc_loop_triangles()
    scale = 1/512
    verts = [v.co for v in mesh.vertices]
    # UVs
    uv = [(0.0,0.0)]*len(verts)
    if mesh.uv_layers:
        for tri in mesh.loop_triangles:
            for li,vi in zip(tri.loops, tri.vertices):
                uv[vi] = (mesh.uv_layers.active.data[li].uv[0], 1.0-mesh.uv_layers.active.data[li].uv[1])
    # indices
    indices=[]
    for tri in mesh.loop_triangles:
        indices.extend([tri.vertices[0],tri.vertices[1],tri.vertices[2]])
    # quantize
    qpos=[]
    for v in verts:
        qpos.extend([max(-32768,min(32767,int(round(v.x/scale)))), max(-32768,min(32767,int(round(v.y/scale)))), max(-32768,min(32767,int(round(v.z/scale))))])
    quv=[]
    for u in uv:
        quv.extend([max(-32768,min(32767,int(round(u[0]*32767)))), max(-32768,min(32767,int(round(u[1]*32767))))])
    meta = {"name": os.path.splitext(os.path.basename(path))[0], "scale": scale, "vertexCount": len(verts), "indexCount": len(indices), "submeshes":[{"texture": obj.active_material.name if obj.active_material else obj.name, "vOff":0,"vCount":len(verts),"iOff":0,"iCount":len(indices)}]}
    meta_b = json.dumps(meta).encode('utf-8')
    out = bytearray()
    out += b'QCM1'
    out += struct.pack('<III', len(meta_b), len(indices), len(verts))
    out += meta_b
    out += struct.pack('<'+'h'*len(qpos), *qpos)
    out += struct.pack('<'+'h'*len(quv), *quv)
    out += struct.pack('<'+'I'*len(indices), *indices)
    open(path,'wb').write(out)
    return len(verts), len(indices)

class ImportQCM1(bpy.types.Operator, ImportHelper):
    bl_idname = 'import_scene.qcm1'
    bl_label = 'Import QCM1'
    filename_ext = '.qcm1'
    filter_glob: StringProperty(default='*.qcm1', options={'HIDDEN'})
    def execute(self, context):
        import_qcm1(context, self.filepath)
        return {'FINISHED'}

class ExportQCM1(bpy.types.Operator, ExportHelper):
    bl_idname = 'export_scene.qcm1'
    bl_label = 'Export QCM1'
    filename_ext = '.qcm1'
    filter_glob: StringProperty(default='*.qcm1', options={'HIDDEN'})
    def execute(self, context):
        v,t = export_qcm1(context, self.filepath)
        self.report({'INFO'}, f'QCM1 exported: {v} verts {t//3} tris')
        return {'FINISHED'}

# MD3 import (basic)
def read_md3(path):
    b=open(path,'rb').read(); dv=b
    def i32(o): return struct.unpack_from('<i',b,o)[0]
    def u32(o): return struct.unpack_from('<I',b,o)[0]
    def f32(o): return struct.unpack_from('<f',b,o)[0]
    def i16(o): return struct.unpack_from('<h',b,o)[0]
    if b[:4]!=b'IDP3': raise ValueError('Not MD3')
    nSurfs=u32(84); ofsSurfs=u32(100); surfs=[]; so=ofsSurfs
    for _ in range(nSurfs):
        name=b[so+4:so+68].split(b'\0',1)[0].decode('latin1','ignore')
        nVerts=u32(so+76); nTris=u32(so+80); ofsTris=u32(so+88); ofsSt=u32(so+96); ofsXyz=u32(so+100); ofsEnd=u32(so+104)
        tris=[struct.unpack_from('<III',b,so+ofsTris+i*12) for i in range(nTris)]
        uvs=[struct.unpack_from('<ff',b,so+ofsSt+i*8) for i in range(nVerts)]
        verts=[(i16(so+ofsXyz+i*8)/64.0, i16(so+ofsXyz+i*8+2)/64.0, i16(so+ofsXyz+i*8+4)/64.0) for i in range(nVerts)]
        surfs.append({'name':name,'verts':verts,'uvs':uvs,'tris':tris}); so+=ofsEnd
    return surfs

def import_md3(context, path):
    surfs=read_md3(path); name=os.path.splitext(os.path.basename(path))[0]
    mesh=bpy.data.meshes.new(name)
    verts=[]; faces=[]; uvs_all=[]; voff=0
    for s in surfs:
        verts.extend(s['verts']); uvs_all.extend(s['uvs'])
        for t in s['tris']: faces.append((t[0]+voff,t[1]+voff,t[2]+voff))
        voff += len(s['verts'])
    mesh.from_pydata(verts,[],faces); mesh.update()
    if not mesh.uv_layers: mesh.uv_layers.new(name='UVMap')
    uv_layer=mesh.uv_layers.active.data
    for poly in mesh.polygons:
        for li,vi in zip(poly.loop_indices, poly.vertices):
            if vi < len(uvs_all): uv_layer[li].uv = uvs_all[vi]
    obj=bpy.data.objects.new(name,mesh); context.collection.objects.link(obj); context.view_layer.objects.active=obj; obj.select_set(True)
    return obj

class ImportMD3(bpy.types.Operator, ImportHelper):
    bl_idname = 'import_scene.md3_qc'
    bl_label = 'Import MD3 (QC/QL)'
    filename_ext = '.md3'
    filter_glob: StringProperty(default='*.md3', options={'HIDDEN'})
    def execute(self, context):
        import_md3(context, self.filepath)
        return {'FINISHED'}

def menu_import(self, context):
    self.layout.operator(ImportQCM1.bl_idname, text='QC QCM1 (.qcm1)')
    self.layout.operator(ImportMD3.bl_idname, text='QC/QL MD3 (.md3)')

def menu_export(self, context):
    self.layout.operator(ExportQCM1.bl_idname, text='QC QCM1 (.qcm1)')

classes = (ImportQCM1, ExportQCM1, ImportMD3)

def register():
    for c in classes: bpy.utils.register_class(c)
    bpy.types.TOPBAR_MT_file_import.append(menu_import)
    bpy.types.TOPBAR_MT_file_export.append(menu_export)

def unregister():
    bpy.types.TOPBAR_MT_file_import.remove(menu_import)
    bpy.types.TOPBAR_MT_file_export.remove(menu_export)
    for c in reversed(classes): bpy.utils.unregister_class(c)

if __name__ == '__main__':
    register()
