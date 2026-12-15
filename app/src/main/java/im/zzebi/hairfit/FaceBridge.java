package im.zzebi.hairfit;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.PointF;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.common.PointF3D;
import com.google.mlkit.vision.facemesh.FaceMesh;
import com.google.mlkit.vision.facemesh.FaceMeshDetection;
import com.google.mlkit.vision.facemesh.FaceMeshDetector;
import com.google.mlkit.vision.facemesh.FaceMeshDetectorOptions;
import com.google.mlkit.vision.facemesh.FaceMeshPoint;

import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/** 웹 화면 → 안드로이드 얼굴 인식(ML Kit 얼굴 메시, CPU) → 점 468개를 웹으로 돌려줌 */
public class FaceBridge {
    private final Activity act;
    private final WebView web;
    private final FaceMeshDetector detector;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    FaceBridge(Activity act, WebView web) {
        this.act = act;
        this.web = web;
        this.detector = FaceMeshDetection.getClient(
                new FaceMeshDetectorOptions.Builder().setUseCase(FaceMeshDetectorOptions.FACE_MESH).build());
    }

    @JavascriptInterface
    public boolean available() { return true; }

    /** dataUrl(jpeg) 한 장에서 얼굴 점을 찾아 window.__nativeFace(id, [[x,y,z]...] 또는 null) 호출 */
    @JavascriptInterface
    public void detect(final int id, final String dataUrl) {
        worker.execute(() -> {
            String out = "null";
            try {
                String b64 = dataUrl.substring(dataUrl.indexOf(',') + 1);
                byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
                Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                if (bmp != null) {
                    List<FaceMesh> faces = Tasks.await(detector.process(InputImage.fromBitmap(bmp, 0)), 5, TimeUnit.SECONDS);
                    FaceMesh best = null;
                    int bestArea = -1;
                    for (FaceMesh f : faces) {
                        int a = f.getBoundingBox().width() * f.getBoundingBox().height();
                        if (a > bestArea) { bestArea = a; best = f; }
                    }
                    if (best != null) {
                        List<FaceMeshPoint> pts = best.getAllPoints();
                        float[][] arr = new float[468][3];
                        int n = 0;
                        for (FaceMeshPoint p : pts) {
                            int i = p.getIndex();
                            if (i < 0 || i >= 468) continue;
                            PointF3D pos = p.getPosition();
                            arr[i][0] = pos.getX(); arr[i][1] = pos.getY(); arr[i][2] = pos.getZ();
                            n++;
                        }
                        if (n >= 468) {
                            StringBuilder sb = new StringBuilder(468 * 20).append('[');
                            for (int i = 0; i < 468; i++) {
                                if (i > 0) sb.append(',');
                                sb.append('[').append(arr[i][0]).append(',').append(arr[i][1]).append(',').append(arr[i][2]).append(']');
                            }
                            out = sb.append(']').toString();
                        }
                    }
                    bmp.recycle();
                }
            } catch (Exception e) {
                out = "null";
            }
            final String js = "window.__nativeFace&&window.__nativeFace(" + id + "," + out + ")";
            act.runOnUiThread(() -> web.evaluateJavascript(js, null));
        });
    }
}
