package com.pilotv.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.pilotv.app.data.Risk
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun PilotVMark(compact: Boolean = false) {
    Column {
        Row(verticalAlignment = Alignment.Bottom) {
            Text("Pilot", color = MaterialTheme.colorScheme.onBackground, fontWeight = FontWeight.SemiBold, fontSize = if (compact) 17.sp else 22.sp)
            Text("V", color = PilotOrange, fontWeight = FontWeight.Bold, fontSize = if (compact) 17.sp else 22.sp)
        }
        Spacer(Modifier.height(2.dp))
        Box(
            Modifier
                .width(if (compact) 46.dp else 58.dp)
                .height(if (compact) 2.dp else 3.dp)
                .background(PilotBlue, RoundedCornerShape(2.dp))
        )
    }
}

@Composable
fun Panel(
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
    ) { Box(Modifier.padding(16.dp)) { content() } }
}

@Composable
fun StatusDot(color: Color, label: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(Modifier.size(7.dp).background(color, RoundedCornerShape(50)))
        Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
fun RiskChip(risk: Risk) {
    val (color, label) = when (risk) {
        Risk.LOW -> RiskLow to "低风险"
        Risk.MEDIUM -> RiskMedium to "中风险"
        Risk.HIGH -> RiskHigh to "高风险"
        Risk.CRITICAL -> RiskCritical to "关键"
        Risk.UNKNOWN -> RiskMedium to "风险未知"
    }
    Surface(shape = RoundedCornerShape(50), color = color.copy(alpha = 0.14f)) {
        Text(
            label,
            color = color,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
        )
    }
}

@Composable
fun EmptyState(title: String, hint: String, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.fillMaxWidth().padding(28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(title, style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

fun relativeTime(millis: Long): String {
    if (millis <= 0L) return "—"
    val delta = System.currentTimeMillis() - millis
    return when {
        delta < 60_000 -> "刚刚"
        delta < 3_600_000 -> "${delta / 60_000} 分钟前"
        delta < 86_400_000 -> "${delta / 3_600_000} 小时前"
        delta < 7 * 86_400_000 -> "${delta / 86_400_000} 天前"
        else -> SimpleDateFormat("MM-dd", Locale.CHINA).format(Date(millis))
    }
}

fun clockTime(millis: Long): String =
    SimpleDateFormat("HH:mm", Locale.CHINA).format(Date(if (millis <= 0) System.currentTimeMillis() else millis))

fun shortOrigin(origin: String): String = origin.removePrefix("https://").removePrefix("http://")
