package ru.sirius.biotech

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BusinessCenter
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material.icons.filled.Lan
import androidx.compose.material.icons.filled.Restaurant
import androidx.compose.material.icons.filled.TheaterComedy
import androidx.compose.material.icons.filled.Elevator
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.SpaceDashboard
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector

internal enum class VenueCategory(val label: String, val fill: Color, val content: Color) {
    Exhibition("Выставка", Color(0xFFCAEBDF), Color(0xFF176B58)),
    Hall("Залы", Color(0xFFDCDFF8), Color(0xFF454A8B)),
    Food("Питание", Color(0xFFF9E5C5), Color(0xFF87521D)),
    Service("Ориентиры", Color(0xFFD6E8F3), Color(0xFF235E78)),
    Offices("Офисы", Color(0xFFE9E6EE), Color(0xFF60576D)),
}

internal data class VenuePlace(
    val id: String,
    val title: String,
    val category: VenueCategory,
    val icon: ImageVector,
    val position: Offset?,
    val mapLabel: String = title,
    val overviewLabel: Boolean = false,
    val searchTerms: String = "",
    val fromDrawing: Boolean = false,
)

internal data class VenueArea(
    val outline: String,
    val category: VenueCategory,
    val placeId: String? = null,
)

internal data class VenueFloor(
    val level: Int,
    val bounds: Rect,
    val outline: String,
    val areas: List<VenueArea>,
    val places: List<VenuePlace>,
) {
    // Both source drawings are turned 90° to keep the building oriented the same way.
    fun toMap(point: Offset) = Offset(bounds.bottom - point.y, point.x - bounds.left)
    fun fromMap(point: Offset) = Offset(point.y + bounds.left, bounds.bottom - point.x)
}

// Visitor schematics traced from the DWG exports. Coordinates are local to each drawing.
internal val venueFloors = listOf(
    VenueFloor(
        level = 1,
        bounds = Rect(-124f, -444f, 883f, 564f), // Bounds of the SBS base plan in drawing coordinates.
        outline = "M 193,73 H 387 V 176 H 445 V 208 H 473 V 154 H 555 L 581,228 " +
            "L 580,268 618,230 767,185 822,326 811,334 833,396 617,465 584,403 " +
            "Q 550,363 512,353 Q 419,318 334,394 Q 291,445 287,508 H 218 " +
            "Q 218,450 249,397 L 220,383 Q 257,320 309,293 Q 347,273 390,257 " +
            "H 356 V 209 H 192 V 176 H 193 Z",
        areas = listOf(
            VenueArea("M 201,81 H 379 V 149 H 231 V 169 H 201 Z", VenueCategory.Service, "it-center"),
            VenueArea("M 201,177 H 229 V 201 H 201 Z M 235,177 H 259 V 201 H 235 Z " +
                "M 266,177 H 285 V 201 H 266 Z M 330,177 H 347 V 201 H 330 Z",
                VenueCategory.Offices),
            VenueArea("M 393,211 H 467 V 246 Q 428,241 393,252 Z", VenueCategory.Offices),
            VenueArea("M 316,301 Q 427,236 533,289 L 522,311 Q 435,284 330,323 Z",
                VenueCategory.Exhibition, "gallery-1"),
            VenueArea("M 361,338 Q 444,294 526,328 L 515,351 Q 443,326 374,362 Z",
                VenueCategory.Hall, "art-classrooms"),
            VenueArea("M 555,314 L 617,362 583,401 533,367 Z", VenueCategory.Service, "lift-hall"),
            VenueArea("M 621,233 L 765,190 811,322 660,372 Z", VenueCategory.Offices),
            VenueArea("M 622,409 L 741,371 759,410 621,455 Z", VenueCategory.Service, "lounge"),
            VenueArea("M 748,369 L 810,349 824,393 766,411 Z", VenueCategory.Food, "dining-1"),
            VenueArea("M 229,499 Q 235,434 283,382 L 316,409 Q 288,444 278,499 Z",
                VenueCategory.Offices),
        ),
        places = listOf(
            VenuePlace("it-center", "Центр информационных технологий", VenueCategory.Service,
                Icons.Default.Lan, Offset(292f, 126f), "ЦИТ", true, "айти ИТ-центр"),
            VenuePlace("gallery-1", "Выставочная зона", VenueCategory.Exhibition,
                Icons.Default.SpaceDashboard, Offset(467f, 291f), overviewLabel = true, searchTerms = "выставка"),
            VenuePlace("art-classrooms", "Художественные классы", VenueCategory.Hall,
                Icons.Default.Palette, Offset(414f, 340f), "Арт-классы", searchTerms = "искусство"),
            VenuePlace("lift-hall", "Лифтовой холл", VenueCategory.Service,
                Icons.Default.Elevator, Offset(586f, 344f), "Лифты", searchTerms = "лифт"),
            VenuePlace("lounge", "Зона рекреации", VenueCategory.Service,
                Icons.Default.Info, Offset(698f, 408f), "Зона отдыха", searchTerms = "отдых"),
            VenuePlace("dining-1", "Зона питания", VenueCategory.Food,
                Icons.Default.Restaurant, Offset(785f, 376f), overviewLabel = true, searchTerms = "еда столовая"),
        ),
    ),
    VenueFloor(
        level = 2,
        bounds = Rect(58f, 39f, 878f, 962f),
        outline = "M 64,90 C 64,54 102,33 131,49 L 414,156 V 267 H 532 Q 565,267 578,304 " +
            "L 595,388 H 624 L 615,354 H 749 Q 759,354 763,371 L 870,697 673,760 " +
            "Q 642,690 597,665 C 531,638 464,648 418,695 Q 369,747 379,815 " +
            "L 386,852 64,955 V 758 L 58,752 64,724 Z",
        areas = listOf(
            VenueArea("M 72,92 C 72,59 103,44 129,57 L 183,79 V 141 H 72 Z", VenueCategory.Offices),
            VenueArea("M 72,148 H 183 V 594 H 72 V 392 H 102 V 292 H 72 Z",
                VenueCategory.Exhibition, "gallery-2"),
            VenueArea("M 196,148 H 273 V 245 H 196 Z M 196,250 H 306 V 350 H 288 V 419 H 196 Z",
                VenueCategory.Hall, "conference"),
            VenueArea("M 320,316 H 341 V 291 H 405 V 420 H 320 Z", VenueCategory.Offices),
            VenueArea("M 425,314 H 463 V 288 H 544 L 560,302 V 332 L 574,345 V 391 H 589 L 597,418 H 425 Z",
                VenueCategory.Hall, "meeting-room"),
            VenueArea("M 86,601 H 183 V 772 H 90 V 625 H 86 Z", VenueCategory.Food),
            VenueArea("M 261,464 H 383 V 559 H 261 Z", VenueCategory.Food),
            VenueArea("M 394,477 Q 405,462 426,462 H 584 Q 605,462 614,489 L 635,578 " +
                "Q 508,535 394,605 Z", VenueCategory.Offices),
            VenueArea("M 384,638 Q 483,558 616,601 Q 630,606 624,621 L 599,661 " +
                "Q 497,612 418,686 L 385,655 Q 374,646 384,638 Z", VenueCategory.Offices),
            VenueArea("M 72,782 H 183 V 811 H 238 V 889 L 72,944 Z", VenueCategory.Service, "press-center"),
            VenueArea("M 265,825 L 372,818 381,849 264,886 Z", VenueCategory.Food, "dining-2"),
            VenueArea("M 625,360 H 747 Q 753,360 756,371 L 827,562 722,593 679,467 654,475 Z",
                VenueCategory.Hall, "lecture-hall"),
            VenueArea("M 731,606 L 763,596 773,621 804,610 825,676 855,667 861,693 774,722 Z",
                VenueCategory.Hall),
            VenueArea("M 675,751 L 769,723 758,698 718,710 693,681 660,708 Z",
                VenueCategory.Hall),
        ),
        places = listOf(
            VenuePlace("gallery-2", "Выставочная зона", VenueCategory.Exhibition,
                Icons.Default.SpaceDashboard, Offset(130f, 306f), overviewLabel = true, searchTerms = "выставка"),
            VenuePlace("conference", "Конференц-залы", VenueCategory.Hall,
                Icons.Default.Groups, Offset(263f, 366f), overviewLabel = true, searchTerms = "конференция"),
            VenuePlace("meeting-room", "Зал заседаний", VenueCategory.Hall,
                Icons.Default.Groups, Offset(500f, 362f), searchTerms = "встречи"),
            VenuePlace("lecture-hall", "Лекционный зал на 816 мест", VenueCategory.Hall,
                Icons.Default.TheaterComedy, Offset(726f, 438f), "Лекционный зал", true, "росатом аудитория 816"),
            VenuePlace("press-center", "Пресс-центр", VenueCategory.Service,
                Icons.Default.BusinessCenter, Offset(126f, 836f), searchTerms = "пресса медиа"),
            VenuePlace("dining-2", "Зона питания", VenueCategory.Food,
                Icons.Default.Restaurant, Offset(319f, 843f), overviewLabel = true, searchTerms = "еда кафе столовая"),
        ),
    ),
)
